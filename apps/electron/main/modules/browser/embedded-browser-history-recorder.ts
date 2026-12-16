import { normalizeBrowserHistoryUrl } from "@mavis/shared/browser-history";
import { BrowserPageTransition } from "../browser-history/browser-history-store";
/**
 * Turns Browser page events into history visits, following Chromium: one visit per main-document
 * commit or single-page-app route change; reloads and fragment changes add none. Mini App pages
 * and URLs other than http(s) / file are never recorded.
 */
export class EmbeddedBrowserHistoryRecorder {
    constructor(sink, logger) {
        this.sink = sink;
        this.logger = logger;
        this.states = new WeakMap();
        this.failureLogged = false;
    }
    /** The host is about to navigate the tab; the next commit is labeled with this intent. */
    noteNavigationIntent(tab, intent) {
        if (tab.miniApp)
            return;
        const state = this.stateOf(tab);
        state.intent = intent;
        delete state.restoredUrl;
    }
    /** The host navigation settled; an unused intent must not label a later page navigation. */
    clearNavigationIntent(tab, intent) {
        const state = this.states.get(tab);
        if (state?.intent === intent)
            delete state.intent;
    }
    /** The tab is about to reopen `url`, a page it showed before; that load is not a new visit. */
    noteRestoredPage(tab, url) {
        if (tab.miniApp || !isRecordableUrl(url))
            return;
        this.stateOf(tab).restoredUrl = url;
    }
    /** `did-navigate`: a main-frame document committed. Chromium error pages do not emit it. */
    onMainDocumentCommitted(tab, url) {
        if (tab.miniApp)
            return;
        const state = this.stateOf(tab);
        const intent = state.intent;
        delete state.intent;
        if (!isRecordableUrl(url)) {
            delete state.url;
            delete state.visitId;
            return;
        }
        const restoredUrl = state.restoredUrl;
        delete state.restoredUrl;
        const previousUrl = state.url;
        const previousVisitId = state.visitId;
        state.url = url;
        if (intent === undefined && restoredUrl !== undefined && sameDocumentUrl(restoredUrl, url)) {
            delete state.visitId;
            return;
        }
        if (previousUrl !== undefined && sameDocumentUrl(previousUrl, url)) {
            state.visitId = this.reload(url, previousVisitId);
            return;
        }
        state.visitId = this.record({ url, transition: transitionFor(intent) });
    }
    /** `did-navigate-in-page` of the main frame: a single-page app changed its route. */
    onSameDocumentNavigation(tab, url, page = {}) {
        if (tab.miniApp)
            return;
        const state = this.stateOf(tab);
        const intent = state.intent;
        delete state.intent;
        if (!isRecordableUrl(url))
            return;
        const previousUrl = state.url;
        state.url = url;
        // A fragment change stays on the page the tab already recorded.
        if (previousUrl !== undefined && sameDocumentUrl(previousUrl, url))
            return;
        delete state.restoredUrl;
        const title = page.title?.trim();
        state.visitId = this.record({
            url,
            transition: transitionFor(intent),
            ...(title && title !== url && title !== previousUrl ? { title } : {}),
            ...(page.faviconUrl ? { faviconUrl: page.faviconUrl } : {}),
        });
    }
    onTitleUpdated(tab, title) {
        const url = this.states.get(tab)?.url;
        const trimmed = title.trim();
        if (tab.miniApp || !url || !trimmed || trimmed === url)
            return;
        this.write((sink) => sink.updateTitle(url, trimmed), undefined);
    }
    onFaviconUpdated(tab, faviconUrl) {
        const url = this.states.get(tab)?.url;
        if (tab.miniApp || !url || !faviconUrl)
            return;
        this.write((sink) => sink.updateFavicon(url, faviconUrl), undefined);
    }
    reload(url, visitId) {
        const touched = this.write((sink) => {
            if (visitId !== undefined && sink.touchVisit(visitId))
                return visitId;
            return (sink.touchLatestVisit(url) ??
                sink.recordVisit({ url, transition: BrowserPageTransition.RELOAD }));
        }, null);
        return touched ?? undefined;
    }
    record(input) {
        return this.write((sink) => sink.recordVisit(input), null) ?? undefined;
    }
    write(operation, fallback) {
        try {
            const sink = this.sink();
            return sink ? operation(sink) : fallback;
        }
        catch (error) {
            if (!this.failureLogged) {
                this.failureLogged = true;
                this.logger?.warn({
                    msg: '[BrowserHistory] record-failed',
                    errorName: error instanceof Error ? error.name : typeof error,
                });
            }
            return fallback;
        }
    }
    stateOf(tab) {
        let state = this.states.get(tab);
        if (!state) {
            state = {};
            this.states.set(tab, state);
        }
        return state;
    }
}

function transitionFor(intent) {
    if (intent === 'typed')
        return BrowserPageTransition.TYPED;
    if (intent === 'forward-back') {
        return BrowserPageTransition.LINK | BrowserPageTransition.FORWARD_BACK;
    }
    return BrowserPageTransition.LINK;
}
/** The store's own rule, so the recorder skips exactly the pages the store would drop. */
function isRecordableUrl(url) {
    return normalizeBrowserHistoryUrl(url) !== null;
}
function withoutFragment(url) {
    const hash = url.indexOf('#');
    return hash === -1 ? url : url.slice(0, hash);
}
function sameDocumentUrl(left, right) {
    return withoutFragment(left) === withoutFragment(right);
}
