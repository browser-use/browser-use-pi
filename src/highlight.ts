import type { CDP } from './cdp.js';

const ORANGE = { r: 255, g: 127, b: 39 };
const CONFIG = {
  showInfo: false,
  contentColor: { ...ORANGE, a: 0.25 },
  paddingColor: { ...ORANGE, a: 0.25 },
  borderColor: { ...ORANGE, a: 1 },
  marginColor: { ...ORANGE, a: 0 },
};
/** As long as Browser Use 0.x brackets were on screen (1 s, then a 300 ms fade). */
const HIGHLIGHT_MS = 1300;

/**
 * Browser Use's orange box around the element a click, focus or text input reached. Nothing is written into the page:
 * the box is Chrome's DevTools overlay (Overlay.highlightNode), painted outside the page's DOM, so no page script,
 * MutationObserver or AX tree sees it. The focused element of a text input is read in an isolated world. The box
 * shows in live view and screencasts; `hidden` hides it for a screenshot, so the model never sees it.
 * Cosmetic failures never fail the action.
 */
export function actionHighlighter(browser: CDP) {
  let generation = 0;
  let shown: { sessionId: string; generation: number } | undefined;
  let capturing = 0;
  let deferred: (() => Promise<void>) | undefined;

  // Bounded: a screenshot never waits long on a cosmetic call (a page frozen by a JS dialog).
  const hide = (sessionId: string) =>
    Promise.race([
      browser.send('Overlay.hideHighlight', undefined, sessionId).catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 1000).unref?.()),
    ]);

  const show = async (
    current: number,
    sessionId: string,
    node: { backendNodeId?: number; nodeId?: number; objectId?: string },
  ) => {
    if (current !== generation) return;
    if (capturing) {
      // A screenshot is being taken: draw once it is captured, so the model never sees the box.
      deferred = () => show(current, sessionId, node);
      return;
    }
    // Overlay needs DOM enabled; both are per session, idempotent and run no page JavaScript.
    await browser.send('DOM.enable', undefined, sessionId);
    await browser.send('Overlay.enable', undefined, sessionId);
    await browser.send('Overlay.highlightNode', { highlightConfig: CONFIG, ...node }, sessionId);
    if (shown && shown.sessionId !== sessionId) void hide(shown.sessionId);
    shown = { sessionId, generation: current };
    setTimeout(() => {
      if (shown?.generation !== current) return;
      shown = undefined;
      void hide(sessionId);
    }, HIGHLIGHT_MS).unref?.();
  };

  const highlight = async (method: string, raw: unknown, sessionId?: string) => {
    const params = raw as {
      type?: string;
      x?: number;
      y?: number;
      backendNodeId?: number;
      nodeId?: number;
      objectId?: string;
    };
    if (
      !sessionId ||
      !(
        (method === 'Input.dispatchMouseEvent' && params.type === 'mouseReleased') ||
        method === 'DOM.focus' ||
        method === 'Input.insertText'
      )
    )
      return;
    const current = ++generation;
    const objectGroup = `bu-pi-highlight-${current}`;
    try {
      let node: { backendNodeId?: number; nodeId?: number; objectId?: string };
      if (method === 'Input.dispatchMouseEvent') {
        const hit = await browser.send(
          'DOM.getNodeForLocation',
          { x: Math.round(params.x!), y: Math.round(params.y!) },
          sessionId,
        );
        node = { backendNodeId: hit.backendNodeId };
      } else if (method === 'DOM.focus') {
        node =
          params.backendNodeId !== undefined
            ? { backendNodeId: params.backendNodeId }
            : params.nodeId !== undefined
              ? { nodeId: params.nodeId }
              : params.objectId
                ? { objectId: params.objectId }
                : {};
      } else {
        // The focused element, read in an isolated world: page getters never run and see nothing.
        const { frameTree } = await browser.send('Page.getFrameTree', undefined, sessionId);
        const { executionContextId } = await browser.send(
          'Page.createIsolatedWorld',
          { frameId: frameTree.frame.id, worldName: 'bu-pi-highlight' },
          sessionId,
        );
        const { result } = await browser.send(
          'Runtime.evaluate',
          { expression: 'document.activeElement', contextId: executionContextId, objectGroup },
          sessionId,
        );
        if (!result.objectId) return;
        // A backend id outlives the released object, for a draw deferred past a screenshot.
        const described = await browser.send(
          'DOM.describeNode',
          { objectId: result.objectId },
          sessionId,
        );
        node = { backendNodeId: described.node.backendNodeId };
      }
      await show(current, sessionId, node);
    } catch {
      // Detached nodes, navigation and unsupported targets must not fail the action.
    } finally {
      if (method === 'Input.insertText')
        await browser
          .send('Runtime.releaseObjectGroup', { objectGroup }, sessionId)
          .catch(() => {});
    }
  };

  /** Around a screenshot: hide the box on screen; a draw that resolves meanwhile waits until after the capture. */
  highlight.hidden = async <T>(capture: () => Promise<T>): Promise<T> => {
    capturing++;
    try {
      if (shown) {
        const { sessionId } = shown;
        shown = undefined;
        await hide(sessionId);
      }
      return await capture();
    } finally {
      if (!--capturing && deferred) {
        const draw = deferred;
        deferred = undefined;
        void draw().catch(() => {});
      }
    }
  };
  return highlight;
}
