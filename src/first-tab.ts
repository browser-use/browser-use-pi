import type { Page } from './page.js';

const EMPTY_URLS = new Set([
  'about:blank',
  'chrome://newtab',
  'chrome://newtab/',
  'chrome://new-tab-page',
  'chrome://new-tab-page/',
]);
type Tab = { targetId: string; url: string; openerId?: string };

/**
 * The empty tab a dedicated browser starts with. The default `page` or the first tabs.open() works in it,
 * whichever comes first, so a host that reads the browser's first tab sees the work. It is never SDK-owned:
 * cleanup leaves it open. One instance outlives reconnect().
 */
export class FirstTab {
  /** The default `page` handle. */
  page: Page | undefined;
  private readonly taken: Set<string>;
  /** Left by a tabs.open() that failed: no caller got a handle, so the next one retries in it, whatever it shows. */
  private failed: string | undefined;

  /** agentTabs: tabs the agent opened before a worker restart; an empty one among them is there on purpose. */
  constructor(agentTabs: string[] = []) {
    this.taken = new Set(agentTabs);
  }
  /** The agent created this tab or holds a handle on it. */
  take(targetId: string) {
    this.taken.add(targetId);
  }
  private find(tabs: Tab[], usable: (tab: Tab) => boolean) {
    return tabs.find(
      (t) =>
        !this.taken.has(t.targetId) &&
        !t.openerId && // a popup that has not navigated yet
        (t.targetId === this.failed || EMPTY_URLS.has(t.url)) &&
        usable(t),
    );
  }
  // Both claims are synchronous after the caller's tab listing, so parallel callers never get the same tab.
  claimForPage(tabs: Tab[], page: Page) {
    const tab = this.find(tabs, () => true);
    if (tab) page.targetId = tab.targetId;
    return tab;
  }
  claimForOpen(tabs: Tab[]) {
    // A `page` that only looked at the empty tab gives it up and gets a tab of its own on its next use.
    const tab = this.find(tabs, (t) => this.page?.targetId !== t.targetId || this.page.release());
    if (tab) this.take(tab.targetId);
    return tab;
  }
  openFailed(targetId: string) {
    this.taken.delete(targetId);
    this.failed = targetId;
  }
}
