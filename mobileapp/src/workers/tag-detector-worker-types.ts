import type {
    PackedVectors,
    ScorablePhotos,
    TagDetector,
} from "@/lib/tag-detectors";

/** Learn one detector per entry of `tags`; each is sent back when it is ready. */
interface TrainDetectorsRequest {
    kind: "train";
    id: number;
    photos: PackedVectors;
    tags: {
        /** One byte per learning photo, 1 when it carries the tag. */
        labels: Uint8Array;
        nameVector?: Float32Array;
    }[];
}

/** Run detectors over photos. */
interface DetectTagsRequest {
    kind: "detect";
    id: number;
    photos: ScorablePhotos;
    detectors: TagDetector[];
}

/** Score candidate photos for one kit. */
interface ScoreForKitRequest {
    kind: "score-for-kit";
    id: number;
    photos: ScorablePhotos;
    /** One byte per learning photo for each kit tag. */
    labelsByTag: Uint8Array[];
    /** The kit tags' detectors, in the same order. */
    detectors: TagDetector[];
    candidates: ScorablePhotos;
}

export type TagDetectorWorkerRequest =
    | TrainDetectorsRequest |
    DetectTagsRequest |
    ScoreForKitRequest;

export interface TagDetectorWorkerResponse {
    id: number;
    /** True on the replies that each carry one trained detector. */
    partial?: boolean;
    trained?: { tagIndex: number; detector: TagDetector };
    /** "detect": log-odds, row-major `photos × detectors`. */
    logOdds?: Float32Array;
    /** "score-for-kit": one score per candidate. */
    scores?: Float64Array;
    error?: string;
}
