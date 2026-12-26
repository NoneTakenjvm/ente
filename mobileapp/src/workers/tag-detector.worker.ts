/// <reference lib="webworker" />

import { errorMessage } from "@/lib/format";
import {
    buildWhitening,
    detectTags,
    scoreForKit,
    trainTagDetector,
} from "@/lib/tag-detectors";
import type {
    TagDetectorWorkerRequest,
    TagDetectorWorkerResponse,
} from "@/workers/tag-detector-worker-types";

const reply = (
    response: TagDetectorWorkerResponse,
    transfer: Transferable[] = [],
): void => {
    self.postMessage(response, transfer);
};

const handleRequest = (request: TagDetectorWorkerRequest): void => {
    const { id } = request;
    switch (request.kind) {
        case "train": {
            const { photos, tags } = request;
            const whitening = buildWhitening(photos);
            tags.forEach(({ labels, nameVector }, tagIndex) => {
                const detector = trainTagDetector(
                    photos,
                    whitening,
                    labels,
                    nameVector,
                );
                reply(
                    { id, partial: true, trained: { tagIndex, detector } },
                    [detector.weights.buffer],
                );
            });
            reply({ id });
            return;
        }
        case "detect": {
            const logOdds = detectTags(request.photos, request.detectors);
            reply({ id, logOdds }, [logOdds.buffer]);
            return;
        }
        case "score-for-kit": {
            const scores = scoreForKit(
                request.photos,
                request.labelsByTag,
                request.detectors,
                request.candidates,
            );
            reply({ id, scores }, [scores.buffer]);
        }
    }
};

self.onmessage = (event: MessageEvent<TagDetectorWorkerRequest>): void => {
    try {
        handleRequest(event.data);
    } catch (error: unknown) {
        reply({
            id: event.data.id,
            error: errorMessage(error, "Tag detectors failed"),
        });
    }
};
