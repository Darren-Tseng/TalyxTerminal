/* Start-of-history edge: once the loaded window has reached the true beginning of the instrument's
   history, a dashed vertical line stands on the first bar with a pill under it saying nothing older
   exists. It replaces the old pane watermark note: the chart's own left boundary is drawn where the
   bars stop instead of being written faintly over the middle of the pane. */
import type {
  IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesPrimitive, SeriesAttachedParameter,
} from "lightweight-charts";
import type { CanvasRenderingTarget2D } from "fancy-canvas";
import { isDarkHex, withAlpha } from "./color";
import type { Bars } from "./bars";
import type { ChartColors } from "./theme";

const LINE_DASH = [5, 4];
const LINE_WIDTH = 1;
const PILL_HEIGHT = 20;
const PILL_BOTTOM = 8;
const PILL_PADDING_X = 9;
const PILL_ICON_WIDTH = 9;
const PILL_RADIUS = 10;
const EDGE_MARGIN = 4;
const LINE_ALPHA = 0.28;
const FILL_ALPHA_DARK = 0.22;
const FILL_ALPHA_LIGHT = 0.16;

export interface HistoryStartSource {
  /** The bars the chart holds; the first one is the boundary. */
  bars(): Bars;
  /** The x of a global row while the axis carries it (row 0 is the first bar), or null: the engine extrapolates any
      logical index, so a row left off a bounded axis has no honest place on screen. */
  xAtRow(row: number): number | null;
  /** Current chart colours (re-read on every paint so a restyle needs no extra call). */
  colors(): ChartColors;
  /** The pill text in the current UI language. */
  label(): string;
}

/** Where the pill sits horizontally: centred on the line, kept inside the pane when the first bar is at an edge. */
export function historyStartPillLeft(lineX: number, pillWidth: number, paneWidth: number): number {
  return Math.max(EDGE_MARGIN, Math.min(lineX - pillWidth / 2, paneWidth - pillWidth - EDGE_MARGIN));
}

export class HistoryStartPrimitive implements ISeriesPrimitive<number> {
  private requestUpdate: () => void = () => undefined;
  private visible = false;
  private readonly view: IPrimitivePaneView;

  constructor(private readonly source: HistoryStartSource) {
    this.view = {
      zOrder: () => "top",
      renderer: (): IPrimitivePaneRenderer => ({ draw: (target: CanvasRenderingTarget2D) => this.draw(target) }),
    };
  }

  attached(param: SeriesAttachedParameter<number>): void {
    this.requestUpdate = param.requestUpdate;
  }

  updateAllViews(): void {}

  paneViews(): readonly IPrimitivePaneView[] { return [this.view]; }

  /** Show the edge only when bars are loaded and history has actually reached its beginning. */
  setVisible(visible: boolean): void {
    if (visible === this.visible) return;
    this.visible = visible;
    this.requestUpdate();
  }

  private draw(target: CanvasRenderingTarget2D): void {
    if (!this.visible) return;
    const first = this.source.bars().time[0];
    if (first === undefined) return;
    // Global row 0 is the first bar; the axis places it (and says when it does not carry it).
    const x = this.source.xAtRow(0);
    // The first bar is the only thing this edge marks; while the view sits on newer bars it is off-screen.
    if (x === null) return;
    const colors = this.source.colors();
    const label = this.source.label();
    if (!label) return;

    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      const width = mediaSize.width, height = mediaSize.height;
      const pillTop = height - PILL_HEIGHT - PILL_BOTTOM;
      if (x < 0 || x > width || width < EDGE_MARGIN * 2 + PILL_ICON_WIDTH || pillTop < 8) return;

      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, width, height);
      ctx.clip();

      ctx.font = `600 ${Math.max(10, Math.round(colors.fontSize))}px ${colors.font}`;
      const textWidth = ctx.measureText(label).width;
      const pillWidth = Math.min(width - EDGE_MARGIN * 2, PILL_PADDING_X * 2 + PILL_ICON_WIDTH + textWidth);
      const pillLeft = historyStartPillLeft(x, pillWidth, width);
      const accent = colors.accent;
      const centerY = pillTop + PILL_HEIGHT / 2;

      // The dashed line stops just above the pill so the pill reads as its end.
      ctx.strokeStyle = withAlpha(colors.text, LINE_ALPHA);
      ctx.lineWidth = LINE_WIDTH;
      ctx.setLineDash(LINE_DASH);
      ctx.beginPath();
      ctx.moveTo(x + 0.5, 0);
      ctx.lineTo(x + 0.5, pillTop - 3);
      ctx.stroke();
      ctx.setLineDash([]);

      // Bottom pill in the event badges' visual language: tinted fill, accent border and text.
      ctx.beginPath();
      ctx.roundRect(pillLeft, pillTop, pillWidth, PILL_HEIGHT, PILL_RADIUS);
      ctx.fillStyle = withAlpha(accent, isDarkHex(colors.background) ? FILL_ALPHA_DARK : FILL_ALPHA_LIGHT);
      ctx.fill();
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1;
      ctx.stroke();

      // A left-pointing arrow: this is where the bars stop, nothing lies further left.
      const arrowX = pillLeft + PILL_PADDING_X;
      ctx.beginPath();
      ctx.moveTo(arrowX + 4.5, centerY - 3.5);
      ctx.lineTo(arrowX, centerY);
      ctx.lineTo(arrowX + 4.5, centerY + 3.5);
      ctx.strokeStyle = accent;
      ctx.lineWidth = 1.4;
      ctx.stroke();

      ctx.fillStyle = accent;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(label, pillLeft + PILL_PADDING_X + PILL_ICON_WIDTH, centerY + 0.5);

      ctx.restore();
    });
  }
}
