import { vi } from "vitest";
import { act, createElement, useEffect } from "react";
import { createRoot } from "react-dom/client";

/** Run a hook in a component; `current` is what it returned last. */
export const renderHook = async <T>(
    useHook: () => T,
): Promise<{ current: T }> => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const result = {} as { current: T };
    const Probe = (): null => {
        const value = useHook();
        useEffect(() => {
            result.current = value;
        });
        return null;
    };
    await act(async () => {
        createRoot(document.createElement("div")).render(createElement(Probe));
    });
    return result;
};
