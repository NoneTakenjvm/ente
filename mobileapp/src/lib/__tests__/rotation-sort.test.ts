import { describe, expect, it } from "vitest";
import { KIT_EMBEDDING_DIMS } from "@/lib/kit-embedding";
import rotationProbe from "@/lib/rotation-probe-weights.json";
import { pickRotationFix, sortFilesByRotationLikelihood } from "@/lib/rotation-sort";
import { bareFile, embMap } from "@/test-utils/fixtures";

/** Unit vector along the probe's turned-90° minus upright weight direction, signed. */
const probeDirection = (sign: 1 | -1): number[] => {
    const { weights } = rotationProbe;
    const raw = Array.from(
        { length: KIT_EMBEDDING_DIMS },
        (_, d) => sign * (weights[KIT_EMBEDDING_DIMS + d]! - weights[d]!),
    );
    const norm = Math.hypot(...raw);
    return raw.map((value) => value / norm);
};

/** Unit vector toward rotation class `k` (its weights minus the others' mean). */
const classDirection = (k: number): number[] => {
    const { weights } = rotationProbe;
    const raw = Array.from({ length: KIT_EMBEDDING_DIMS }, (_, d) => {
        const own = weights[k * KIT_EMBEDDING_DIMS + d]!;
        let others = 0;
        for (let other = 0; other < 4; other++) {
            others += other === k ? 0 : weights[other * KIT_EMBEDDING_DIMS + d]!;
        }
        return own - others / 3;
    });
    const norm = Math.hypot(...raw);
    return raw.map((value) => value / norm);
};

describe("pickRotationFix", () => {
    it("undoes the quarter turns the four copies agree on", () => {
        const copiesAt = (quarterTurns: number): number[][] =>
            [0, 1, 2, 3].map((t) => classDirection((quarterTurns + t) % 4));
        expect(pickRotationFix(copiesAt(0))).toBeUndefined();
        expect(pickRotationFix(copiesAt(1))).toBe(270);
        expect(pickRotationFix(copiesAt(2))).toBe(180);
        expect(pickRotationFix(copiesAt(3))).toBe(90);
    });
});

describe("sortFilesByRotationLikelihood", () => {
    it("puts a turned-looking photo first and unscored files last", () => {
        const files = [bareFile(1), bareFile(2), bareFile(3)];
        const embeddings = embMap([
            [2, probeDirection(-1)],
            [3, probeDirection(1)],
        ]);
        expect(
            sortFilesByRotationLikelihood(files, embeddings).map((file) => file.id),
        ).toEqual([3, 2, 1]);
    });
});
