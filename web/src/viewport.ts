export type VisualViewportMeasurements = {
  innerHeight: number;
  clientHeight?: number;
  visualHeight: number;
  offsetTop: number;
  scale: number;
};

export type VisualViewportState =
  | { active: false }
  | { active: true; heightPx: number; offsetTopPx: number };

export function visualViewportState(measurements: VisualViewportMeasurements): VisualViewportState {
  const { innerHeight, clientHeight, visualHeight, offsetTop, scale } = measurements;
  if (![innerHeight, visualHeight, offsetTop, scale].every(Number.isFinite) || innerHeight <= 0 || visualHeight <= 0 || scale <= 0) return { active: false };
  if (clientHeight !== undefined && (!Number.isFinite(clientHeight) || clientHeight <= 0)) return { active: false };
  if (Math.abs(scale - 1) > 0.01) return { active: false };
  const layoutHeight = clientHeight === undefined ? innerHeight : Math.max(innerHeight, clientHeight);
  if (visualHeight > layoutHeight + 1) return { active: false };
  if (layoutHeight - visualHeight <= 1 && offsetTop <= 1) return { active: false };
  return {
    active: true,
    heightPx: Math.floor(visualHeight),
    offsetTopPx: Math.round(Math.max(0, offsetTop)),
  };
}

export type VisualViewportTarget = {
  style: Pick<CSSStyleDeclaration, 'setProperty' | 'removeProperty'>;
  setAttribute: (name: string, value: string) => void;
  removeAttribute: (name: string) => void;
};

export function applyVisualViewportState(root: VisualViewportTarget, state: VisualViewportState) {
  if (state.active) {
    root.style.setProperty('--app-height', `${state.heightPx}px`);
    root.style.setProperty('--app-offset-top', `${state.offsetTopPx}px`);
    root.setAttribute('data-visual-viewport', 'active');
  } else {
    root.style.removeProperty('--app-height');
    root.style.removeProperty('--app-offset-top');
    root.removeAttribute('data-visual-viewport');
  }
}

export function syncVisualViewport(win: Window = window): () => void {
  const visual = win.visualViewport;
  if (!visual) return () => undefined;
  const sync = () => {
    applyVisualViewportState(
      win.document.documentElement,
      visualViewportState({
        innerHeight: win.innerHeight,
        clientHeight: win.document.documentElement.clientHeight,
        visualHeight: visual.height,
        offsetTop: visual.offsetTop,
        scale: visual.scale,
      }),
    );
  };
  sync();
  visual.addEventListener('resize', sync);
  visual.addEventListener('scroll', sync);
  win.addEventListener('resize', sync);
  win.addEventListener('orientationchange', sync);
  return () => {
    visual.removeEventListener('resize', sync);
    visual.removeEventListener('scroll', sync);
    win.removeEventListener('resize', sync);
    win.removeEventListener('orientationchange', sync);
    applyVisualViewportState(win.document.documentElement, { active: false });
  };
}
