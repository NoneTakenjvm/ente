import { describe, expect, it } from "vitest";
import { withExternalWeights } from "@/lib/onnx-external-weights";

const varint = (value: number): number[] =>
    value < 128 ?
        [value] :
        [(value % 128) + 128, ...varint(Math.floor(value / 128))];

const numberField = (number: number, value: number): number[] => [
    ...varint(number * 8),
    ...varint(value),
];

const bytesField = (number: number, payload: number[]): number[] => [
    ...varint(number * 8 + 2),
    ...varint(payload.length),
    ...payload,
];

const text = (value: string): number[] => [...new TextEncoder().encode(value)];

const externalData = (key: string, value: string): number[] =>
    bytesField(13, [
        ...bytesField(1, text(key)),
        ...bytesField(2, text(value)),
    ]);

/** Position of `needle` inside `haystack`, or -1. */
const indexOfBytes = (haystack: number[], needle: number[]): number =>
    haystack.findIndex((_, start) =>
        needle.every((byte, index) => haystack[start + index] === byte));

describe("withExternalWeights", () => {
    const bigData = Array.from({ length: 2000 }, (_, index) => index % 251);
    const smallData = [9, 8, 7, 6];
    // dims (varint), data_type, name.
    const bigHeader = [
        ...numberField(1, 500),
        ...numberField(2, 1),
        ...bytesField(8, text("big")),
    ];
    const smallTensor = bytesField(5, [
        ...numberField(1, 1),
        ...bytesField(8, text("small")),
        ...bytesField(9, smallData),
    ]);
    const before = [
        ...numberField(1, 8),
        ...bytesField(2, text("producer")),
    ];
    const node = bytesField(1, bytesField(4, text("MatMul")));
    const graphName = bytesField(2, text("graph"));
    // opset_import: a nested message after the graph.
    const after = bytesField(8, numberField(2, 17));
    const model = [
        ...before,
        ...bytesField(7, [
            ...node,
            ...bytesField(5, [...bigHeader, ...bytesField(9, bigData)]),
            ...smallTensor,
            ...graphName,
        ]),
        ...after,
    ];

    it("points big initializers into the input and keeps everything else", () => {
        const offset = indexOfBytes(model, bigData);
        const expected = [
            ...before,
            ...bytesField(7, [
                ...node,
                ...bytesField(5, [
                    ...bigHeader,
                    ...externalData("location", "weights"),
                    ...externalData("offset", String(offset)),
                    ...externalData("length", "2000"),
                    ...numberField(14, 1),
                ]),
                ...smallTensor,
                ...graphName,
            ]),
            ...after,
        ];

        const result = withExternalWeights(Uint8Array.from(model), "weights");

        expect([...result]).toEqual(expected);
        expect(model.slice(offset, offset + 2000)).toEqual(bigData);
        expect(indexOfBytes([...result], bigData.slice(0, 32))).toBe(-1);
    });

    it("counts offsets from the start of a view", () => {
        const padded = Uint8Array.from([0, 0, 0, ...model]);

        expect(withExternalWeights(padded.subarray(3), "weights")).toEqual(
            withExternalWeights(Uint8Array.from(model), "weights"),
        );
    });

    it("rejects a truncated model", () => {
        expect(() =>
            withExternalWeights(
                Uint8Array.from(model.slice(0, 100)),
                "weights",
            )).toThrow("truncated");
    });
});
