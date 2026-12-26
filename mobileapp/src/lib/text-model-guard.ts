/**
 * Keeps the CLIP text model from closing the page more than once.
 *
 * [Note: Text model crash guard]
 *
 * The text model is the largest thing this app loads. A phone that cannot fit
 * it closes the page, with no error to catch. So a mark is kept in localStorage
 * while the model is in use on a visible page: finding one at the next start
 * means the page died. From then on only a description search may load the
 * model. When that works, so may others again.
 */

const MARK_KEY = "ntphotos-text-model-loading";

/** The page died the last time it used the text model. */
let closedPage =
    typeof window !== "undefined" &&
    window.localStorage.getItem(MARK_KEY) !== null;

let runningRequests = 0;

/** Whether the text model may load without the user asking for it. */
export const mayLoadTextModelUnasked = (): boolean => !closedPage;

/** Run a request to the text model, marked as described above. */
export const guardTextModel = async <T>(
    request: () => Promise<T>,
): Promise<T> => {
    runningRequests += 1;
    updateMark();
    try {
        const reply = await request();
        closedPage = false;
        return reply;
    } finally {
        runningRequests -= 1;
        updateMark();
    }
};

/** A page that is hidden or left may be closed for any reason. */
const updateMark = (
    pageVisible: boolean = document.visibilityState === "visible",
): void => {
    if (closedPage || (runningRequests > 0 && pageVisible)) {
        window.localStorage.setItem(MARK_KEY, "1");
    } else {
        window.localStorage.removeItem(MARK_KEY);
    }
};

/** The mark may be another tab's, so it is left alone while nothing runs. */
const handlePageChange = (pageVisible?: boolean): void => {
    if (runningRequests > 0) {
        updateMark(pageVisible);
    }
};

if (typeof window !== "undefined") {
    document.addEventListener("visibilitychange", () => handlePageChange());
    window.addEventListener("pagehide", () => handlePageChange(false));
}
