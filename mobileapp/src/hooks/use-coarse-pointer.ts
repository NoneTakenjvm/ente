import { useMediaQuery } from "@/hooks/use-media-query";

/**
 * Whether the primary pointing device is coarse (touch). Defaults to true
 * before hydration so the mobile-first PWA does not flash a desktop close
 * control on phones.
 */
export const useCoarsePointer = (): boolean =>
    useMediaQuery("(pointer: coarse)", true);
