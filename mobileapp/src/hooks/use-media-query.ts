import { useCallback, useSyncExternalStore } from "react";

/**
 * Whether a CSS media query matches, kept up to date.
 *
 * @param fallback the answer before hydration
 */
export const useMediaQuery = (query: string, fallback: boolean): boolean => {
    const subscribe = useCallback(
        (onStoreChange: () => void): (() => void) => {
            const mediaQuery = window.matchMedia(query);
            mediaQuery.addEventListener("change", onStoreChange);
            return (): void => {
                mediaQuery.removeEventListener("change", onStoreChange);
            };
        },
        [query],
    );
    return useSyncExternalStore(
        subscribe,
        (): boolean => window.matchMedia(query).matches,
        (): boolean => fallback,
    );
};
