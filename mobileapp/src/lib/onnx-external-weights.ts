/**
 * Rewrite an ONNX model so that its big weights are read from the model file
 * itself as ONNX external data. Only the protobuf fields on the way to an
 * initializer are decoded:
 *
 * ModelProto.graph (7) → GraphProto.initializer (5) → TensorProto.
 */

const GRAPH_FIELD = 7;
const INITIALIZER_FIELD = 5;
const RAW_DATA_FIELD = 9;
const EXTERNAL_DATA_FIELD = 13;
const DATA_LOCATION_FIELD = 14;
/** `TensorProto.DataLocation.EXTERNAL`. */
const EXTERNAL = 1;

const VARINT_WIRE = 0;
const FIXED64_WIRE = 1;
const LENGTH_WIRE = 2;
const FIXED32_WIRE = 5;

/** Smaller tensors stay inline: ONNX Runtime may need them to build the graph. */
const MINIMUM_EXTERNAL_BYTES = 1024;

interface ProtobufField {
    number: number;
    wireType: number;
    /** Offset of the field's tag. */
    start: number;
    /** Offset of the value, after any length prefix. */
    valueStart: number;
    end: number;
}

/** Returns the replacement for a field, or `undefined` to keep it as it is. */
type ReplaceField = (field: ProtobufField) => Uint8Array[] | undefined;

/**
 * Return a small copy of an ONNX model in which every initializer with at least
 * 1 KB of raw data refers to its bytes inside `model` as external data. Pass
 * `model` to ONNX Runtime as the external data file named `location`.
 *
 * [Note: ONNX weights as external data] Loading a model from one buffer makes
 * ONNX Runtime copy the file into its heap, parse that into a second copy and
 * build tensors as a third, which kills the page on phones for the 254 MB text
 * model. External data is copied once per tensor, roughly halving the peak.
 * The weights are never copied here either.
 */
export const withExternalWeights = (
    model: Uint8Array,
    location: string,
): Uint8Array =>
    concatenate(
        replaceFields(model, 0, model.length, (graph) =>
            isMessage(graph, GRAPH_FIELD) ?
                lengthDelimited(
                    GRAPH_FIELD,
                    replaceFields(
                        model,
                        graph.valueStart,
                        graph.end,
                        (tensor) =>
                            isMessage(tensor, INITIALIZER_FIELD) ?
                                externalTensor(model, tensor, location) :
                                undefined,
                    ),
                ) :
                undefined),
    );

const externalTensor = (
    model: Uint8Array,
    tensor: ProtobufField,
    location: string,
): Uint8Array[] | undefined => {
    const rawData = readFields(model, tensor.valueStart, tensor.end).find(
        (field) => isMessage(field, RAW_DATA_FIELD),
    );
    if (!rawData || rawData.end - rawData.valueStart < MINIMUM_EXTERNAL_BYTES) {
        return undefined;
    }
    const kept = replaceFields(model, tensor.valueStart, tensor.end, (field) =>
        field.number === RAW_DATA_FIELD ||
            field.number === DATA_LOCATION_FIELD ?
            [] :
            undefined);
    return lengthDelimited(INITIALIZER_FIELD, [
        ...kept,
        ...externalDataEntry("location", location),
        ...externalDataEntry("offset", String(rawData.valueStart)),
        ...externalDataEntry("length", String(rawData.end - rawData.valueStart)),
        Uint8Array.from([
            ...varint(DATA_LOCATION_FIELD * 8 + VARINT_WIRE),
            EXTERNAL,
        ]),
    ]);
};

/** One `StringStringEntryProto` of `TensorProto.external_data`. */
const externalDataEntry = (key: string, value: string): Uint8Array[] => {
    const encoder = new TextEncoder();
    return lengthDelimited(EXTERNAL_DATA_FIELD, [
        ...lengthDelimited(1, [encoder.encode(key)]),
        ...lengthDelimited(2, [encoder.encode(value)]),
    ]);
};

const isMessage = (field: ProtobufField, number: number): boolean =>
    field.number === number && field.wireType === LENGTH_WIRE;

/** The fields of a message as byte slices, with some of them replaced. */
const replaceFields = (
    bytes: Uint8Array,
    start: number,
    end: number,
    replace: ReplaceField,
): Uint8Array[] =>
    readFields(bytes, start, end).flatMap(
        (field) => replace(field) ?? [bytes.subarray(field.start, field.end)],
    );

const readFields = (
    bytes: Uint8Array,
    start: number,
    end: number,
): ProtobufField[] => {
    const fields: ProtobufField[] = [];
    let offset = start;
    // Multiply instead of shifting: offsets outgrow 32-bit shifts.
    const readVarint = (): number => {
        let value = 0;
        let scale = 1;
        let byte: number;
        do {
            byte = bytes[offset++]!;
            value += (byte % 128) * scale;
            scale *= 128;
        } while (byte >= 128);
        return value;
    };
    while (offset < end) {
        const fieldStart = offset;
        const tag = readVarint();
        const wireType = tag % 8;
        let valueStart = offset;
        if (wireType === VARINT_WIRE) {
            readVarint();
        } else if (wireType === LENGTH_WIRE) {
            const length = readVarint();
            valueStart = offset;
            offset += length;
        } else if (wireType === FIXED64_WIRE) {
            offset += 8;
        } else if (wireType === FIXED32_WIRE) {
            offset += 4;
        } else {
            throw new Error("not an ONNX model: unknown protobuf wire type");
        }
        if (offset > end) {
            throw new Error("not an ONNX model: truncated protobuf field");
        }
        fields.push({
            number: Math.floor(tag / 8),
            wireType,
            start: fieldStart,
            valueStart,
            end: offset,
        });
    }
    return fields;
};

/** A length-delimited field: its header followed by the payload parts. */
const lengthDelimited = (
    number: number,
    payload: Uint8Array[],
): Uint8Array[] => [
    Uint8Array.from([
        ...varint(number * 8 + LENGTH_WIRE),
        ...varint(payload.reduce((total, part) => total + part.length, 0)),
    ]),
    ...payload,
];

const varint = (value: number): number[] => {
    const bytes: number[] = [];
    let rest = value;
    while (rest >= 128) {
        bytes.push((rest % 128) + 128);
        rest = Math.floor(rest / 128);
    }
    bytes.push(rest);
    return bytes;
};

const concatenate = (parts: Uint8Array[]): Uint8Array => {
    const bytes = new Uint8Array(
        parts.reduce((total, part) => total + part.length, 0),
    );
    let offset = 0;
    for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
    }
    return bytes;
};
