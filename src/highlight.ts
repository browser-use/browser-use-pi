import type { CDP } from './cdp.js';

const ORANGE = { r: 255, g: 127, b: 39 };
/** Overlay.highlightRect's fill and outline. */
const BOX = { color: { ...ORANGE, a: 0.15 }, outlineColor: { ...ORANGE, a: 1 } };
/** As long as Browser Use 0.x brackets were on screen (1 s, then a 300 ms fade). */
const HIGHLIGHT_MS = 1300;
type Rect = { x: number; y: number; width: number; height: number };

/**
 * Browser Use's orange box around the element a click, focus or text input reached. Nothing is written into the page:
 * the box is Chrome's DevTools overlay (Overlay.highlightRect around the element's DOM.getContentQuads), painted
 * outside the page's DOM, so no page script, MutationObserver or AX tree sees it. A rectangle, not
 * Overlay.highlightNode: that one outlines only an element's own CSS border, so a borderless link got a faint tint and
 * no outline. The focused element of a text input is read in an isolated world. The box shows in live view and
 * screencasts; `hidden` hides it for a screenshot, so the model never sees it. Cosmetic failures never fail the action.
 */
export function actionHighlighter(browser: CDP) {
  let generation = 0;
  let shown: { sessionId: string; generation: number } | undefined;
  let capturing = 0;
  let deferred: (() => Promise<void>) | undefined;
  // The draws in flight: a screenshot waits for them (bounded), then hides what they drew.
  let drawing: Promise<void> = Promise.resolve();

  // Bounded: a screenshot never waits long on a cosmetic call (a page frozen by a JS dialog).
  const bounded = (call: Promise<unknown>) =>
    Promise.race([
      call.then(
        () => {},
        () => {},
      ),
      new Promise<void>((resolve) => setTimeout(resolve, 1000).unref?.()),
    ]);
  const hide = (sessionId: string) =>
    bounded(browser.send('Overlay.hideHighlight', undefined, sessionId));

  const draw = async (current: number, sessionId: string, rect: Rect) => {
    // Overlay needs DOM enabled; both are per session, idempotent and run no page JavaScript.
    await browser.send('DOM.enable', undefined, sessionId);
    await browser.send('Overlay.enable', undefined, sessionId);
    // Checked in the tick that sends the box: a screenshot that starts later hides it after it, on the same session.
    if (current !== generation) return;
    if (capturing) {
      deferred = () => show(current, sessionId, rect);
      return;
    }
    if (shown && shown.sessionId !== sessionId) void hide(shown.sessionId);
    shown = { sessionId, generation: current };
    await browser.send('Overlay.highlightRect', { ...rect, ...BOX }, sessionId);
    setTimeout(() => {
      if (shown?.generation !== current) return;
      shown = undefined;
      void hide(sessionId);
    }, HIGHLIGHT_MS).unref?.();
  };

  const show = (current: number, sessionId: string, rect: Rect): Promise<void> => {
    if (current !== generation) return Promise.resolve();
    if (capturing) {
      // A screenshot is being taken: draw once it is captured, so the model never sees the box.
      deferred = () => show(current, sessionId, rect);
      return Promise.resolve();
    }
    const run = draw(current, sessionId, rect);
    drawing = Promise.all([drawing, bounded(run)]).then(() => {});
    return run;
  };

  /** The element's box in its frame's viewport: the union of its content quads (an inline link spans lines). */
  const rectOf = async (
    sessionId: string,
    node: { backendNodeId?: number; nodeId?: number; objectId?: string },
  ): Promise<Rect> => {
    const { quads } = await browser.send('DOM.getContentQuads', node, sessionId);
    const xs = quads.flatMap((q) => q.filter((_, i) => i % 2 === 0));
    const ys = quads.flatMap((q) => q.filter((_, i) => i % 2 === 1));
    const x = Math.round(Math.min(...xs));
    const y = Math.round(Math.min(...ys));
    return {
      x,
      y,
      width: Math.round(Math.max(...xs)) - x,
      height: Math.round(Math.max(...ys)) - y,
    };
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
        node = { objectId: result.objectId };
      }
      await show(current, sessionId, await rectOf(sessionId, node));
    } catch {
      // Detached nodes, navigation and unsupported targets must not fail the action.
    } finally {
      if (method === 'Input.insertText')
        await browser
          .send('Runtime.releaseObjectGroup', { objectGroup }, sessionId)
          .catch(() => {});
    }
  };

  /**
   * Around a screenshot: wait for a draw in flight, hide the box on screen; a draw that resolves meanwhile waits until
   * after the capture.
   */
  highlight.hidden = async <T>(capture: () => Promise<T>): Promise<T> => {
    capturing++;
    try {
      await drawing; // a box already sent lands before the hide below, never between it and the capture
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
