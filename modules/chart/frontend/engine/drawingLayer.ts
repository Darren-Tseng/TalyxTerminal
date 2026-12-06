/* One pane's drawings as one series primitive: it paints every drawing of the pane, puts the
   focused drawing's anchors on both axes, and answers hit tests. `updateAllViews` runs several times per data update, so it
   only marks the geometry stale; geometry is built the first time a frame, an axis or a hit test needs it, off-screen
   drawings dropped (spike pitfall 2). */
import type {
  IChartApiBase, IPrimitivePaneRenderer, IPrimitivePaneView, ISeriesApi, ISeriesPrimitive, ISeriesPrimitiveAxisView,
  Logical, PrimitiveHoveredItem, SeriesAttachedParameter, SeriesType,
} from "lightweight-charts";
import type { CanvasRenderingTarget2D } from "fancy-canvas";
import { buildOverlayGeometry, buildOverlayRuntimeData, type OverlayGeometryFigure, type OverlayPixelPoint, type OverlayRuntimeData } from "../drawings/geometry";
import { anchorHandlesAtY, overlayControlHandles, overlayHandleCursor, hitTestOverlayInteractionSurface, type OverlayControlHandle, type OverlayEdge, type OverlayInteractionHit } from "../drawings/interactionGeometry";
import { overlayInteraction, type OverlayType } from "../drawings/registry";
import { POSITION_TOOLS } from "../drawings/defaults";
import { createAnchoredVwapAccumulator, regressionValueAt } from "../drawings/statisticalOverlays";
import { volumeProfilePocPrice } from "../drawings/volumeProfile";
import type { Drawing, GeometryBar, OverlaySettings, Point } from "../drawings/types";
import { logicalToX, type TimeMap } from "./timeMap";
import { withAlpha, type ChartColors } from "./theme";
import { contrastInk, tokenValue } from "@talyx/sdk";

/** What the pointer is doing with one pane's drawings. `dragCursor` is the cursor a running drag holds under the pointer
    (a position edge keeps its resize direction, the whole drawing grabs), so it does not fall back to the hover's cursor
    when the pointer leaves the shape. */
export interface DrawingFocus { selected: string | null; hovered: string | null; hoveredHandle: string | null; dragging: boolean; dragCursor: string | null }

export interface DrawingLayerContext {
  timeMap(): TimeMap;
  /** Bars as objects, built only when a drawing reads them (regression, anchored VWAP, ranges). */
  geometryBars(): readonly GeometryBar[];
  formatTime(time: number): string;
  formatPrice(price: number): string;
  colors: ChartColors;
  /** Position size readouts: the value of one price unit, when the instrument says it. */
  pointValue: number | null;
}

interface Surface { drawing: Drawing; pixels: OverlayPixelPoint[]; figures: OverlayGeometryFigure[]; handles: OverlayControlHandle[] }

const READS_BARS = new Set(["regression_trend", "anchored_vwap", "volume_profile", "info_line", "measure", "date_range", "date_price_range", "trendline", "ray", "extended_line", "arrow"]);
/** TradingView's default Fibonacci level colours, as the nearest colours of the user palette. */
const LEVEL_COLORS: Record<string, string> = {
  "0": "--tx-user-palette-3", "0.236": "--tx-user-palette-5", "0.382": "--tx-user-palette-6", "0.5": "--tx-user-palette-8", "0.618": "--tx-user-palette-9",
  "0.786": "--tx-user-palette-11", "1": "--tx-user-palette-3", "1.618": "--tx-user-palette-12", "2.618": "--tx-user-palette-5", "3.618": "--tx-user-palette-13",
  "4.236": "--tx-user-palette-14",
};
const LEVEL_TOOLS = new Set(["fib", "fib_extension", "fib_channel", "gann_box", "gann_fan", "fib_time"]);
export const HIT_TOLERANCE = 5;

export class DrawingLayer implements ISeriesPrimitive<number> {
  private chart!: IChartApiBase<number>;
  series!: ISeriesApi<SeriesType, number>;
  private request: () => void = () => undefined;
  private drawings: Drawing[] = [];
  private preview: Drawing | null = null;
  private surfaces: Surface[] = [];
  /** The magnet's point under the pointer before a tool's first click; painted, never hit-tested. */
  private anchor: OverlayPixelPoint | null = null;
  private stale = true;
  private priceViews: AxisLabel[] = [];
  private timeViews: AxisLabel[] = [];
  readonly focus: DrawingFocus = { selected: null, hovered: null, hoveredHandle: null, dragging: false, dragCursor: null };
  private readonly view: IPrimitivePaneView;

  constructor(private readonly context: DrawingLayerContext) {
    this.view = { zOrder: () => "top", renderer: () => { this.ensure(); return new DrawingRenderer(this.surfaces, this.focus, context.colors, this.anchor); } };
  }

  attached(param: SeriesAttachedParameter<number>) { this.chart = param.chart; this.series = param.series as ISeriesApi<SeriesType, number>; this.request = param.requestUpdate; }
  detached() {}
  updateAllViews() { this.stale = true; }
  paneViews() { return [this.view]; }
  priceAxisViews() { this.ensure(); return this.priceViews; }
  timeAxisViews() { this.ensure(); return this.timeViews; }

  /** The pane's drawings, in z-order; `preview` is a drawing being made or dragged (shown in place of its committed self). */
  show(drawings: Drawing[], preview: Drawing | null = this.preview): void {
    this.drawings = drawings; this.preview = preview; this.redraw();
  }
  setPreview(preview: Drawing | null): void { this.preview = preview; this.redraw(); }
  /** The magnet's preview point in pane pixels, or null to clear it. A repaint only: the geometry stays as it is. */
  setAnchor(pixel: OverlayPixelPoint | null): void {
    const next = pixel === null ? null : { x: Math.round(pixel.x), y: Math.round(pixel.y) };
    const same = next === null ? this.anchor === null : this.anchor !== null && this.anchor.x === next.x && this.anchor.y === next.y;
    if (same) return;
    this.anchor = next;
    this.request();
  }
  get previewDrawing(): Drawing | null { return this.preview; }
  drawing(id: string): Drawing | undefined { return this.preview?.id === id ? this.preview : this.drawings.find(item => item.id === id); }
  redraw(): void { this.stale = true; this.request(); }

  get width(): number { return this.chart.timeScale().width(); }
  get height(): number { try { return this.series ? this.series.getPane().getHeight() : 0; } catch { return 0; } }
  barSpacing(): number { return this.chart.timeScale().options().barSpacing; }

  toPixel(point: Point): OverlayPixelPoint | null {
    const logical = this.context.timeMap().toLogical(point.time);
    if (logical === null) return null;
    const x = logicalToX(this.chart.timeScale(), logical), y = this.series.priceToCoordinate(point.price);
    return x === null || y === null ? null : { x, y };
  }

  /** A pixel back to a point; the time lands on a whole bar (TradingView anchors to bars). */
  fromPixel(x: number, y: number): Point | null {
    const logical = this.chart.timeScale().coordinateToLogical(x), price = this.series.coordinateToPrice(y);
    if (logical === null || price === null) return null;
    const time = this.context.timeMap().snapTime(logical);
    return time === null ? null : { time, price };
  }

  /** The bar under a pixel, for the OHLC magnet. */
  barAt(x: number): GeometryBar | null {
    const logical = this.chart.timeScale().coordinateToLogical(x);
    if (logical === null) return null;
    const index = Math.round(logical), bars = this.context.geometryBars();
    return index >= 0 && index < bars.length ? bars[index] : null;
  }
  priceToY(price: number): number | null { return this.series.priceToCoordinate(price); }

  /** A volume profile's point of control, from the pane's own bars and the drawing's time range; null without volume in it.
      The drawing controller writes this back into the profile's two anchor prices when it is done placing or dragging. */
  volumeProfilePoc(tool: OverlayType, points: readonly Point[], settings?: OverlaySettings): number | null {
    if (tool !== "volume_profile") return null;
    return volumeProfilePocPrice(points.map(point => ({ timestamp: point.time, value: point.price })), this.context.geometryBars(), settings);
  }

  /** Topmost drawing under the pointer; the selected drawing's handles win. */
  hit(x: number, y: number): { drawing: Drawing; hit: OverlayInteractionHit } | null {
    this.ensure();
    const point = { x, y };
    const selected = this.surfaces.find(surface => surface.drawing.id === this.focus.selected);
    if (selected) {
      const hit = hitTestOverlayInteractionSurface({ type: selected.drawing.tool, figures: selected.figures, handles: selected.handles, tolerance: 8 }, point);
      if (hit) return { drawing: selected.drawing, hit };
    }
    for (let index = this.surfaces.length - 1; index >= 0; index--) {
      const surface = this.surfaces[index];
      const hit = hitTestOverlayInteractionSurface({ type: surface.drawing.tool, figures: surface.figures, handles: surface.drawing.id === this.focus.hovered ? surface.handles : [], tolerance: HIT_TOLERANCE }, point);
      if (hit) return { drawing: surface.drawing, hit };
    }
    return null;
  }

  hitTest(x: number, y: number): PrimitiveHoveredItem | null {
    // A drag holds the grabbed edge's own cursor under the pointer, even once the pointer has left the drawing (else the
    // cursor would wrongly turn back into the hover's move/pointer).
    if (this.focus.dragging && this.focus.dragCursor) {
      return { externalId: this.focus.selected ?? "", zOrder: "top", cursorStyle: this.focus.dragCursor };
    }
    const found = this.hit(x, y);
    if (!found) return null;
    const cursorStyle = found.hit.kind === "handle" ? overlayHandleCursor(found.hit.handle)
      : this.focus.dragging ? "grabbing" : "move";
    return { externalId: found.drawing.id, zOrder: "top", cursorStyle };
  }

  private ensure(): void {
    if (!this.stale) return;
    this.stale = false;
    const width = this.width, height = this.height, bounds = { width, height };
    const shown = this.preview ? [...this.drawings.filter(item => item.id !== this.preview!.id), this.preview] : this.drawings;
    this.surfaces = [];
    for (const drawing of shown) {
      if (!drawing.visible) continue;
      const pixels = drawing.points.map(point => this.toPixel(point));
      if (pixels.some(pixel => pixel === null)) continue;
      const placed = pixels as OverlayPixelPoint[];
      const runtime = this.runtime(drawing);
      const figures = buildOverlayGeometry(drawing.tool, placed, bounds, runtime);
      if (!onScreen(figures, placed, width, height)) continue;
      // A volume profile's two anchors ride its point-of-control line while idle; a drawing being dragged keeps them under
      // the pointer, and its own release writes the prices back.
      const pocY = drawing.tool === "volume_profile" && !this.focus.dragging ? runtime.projectedVolumeProfile?.poc ?? null : null;
      this.surfaces.push({ drawing, pixels: placed, figures, handles: anchorHandlesAtY(overlayControlHandles(drawing.tool, placed), pocY) });
    }
    this.axisViews();
  }

  private runtime(drawing: Drawing): OverlayRuntimeData {
    const points = drawing.points.map(point => ({ timestamp: point.time, value: point.price }));
    const bars = READS_BARS.has(drawing.tool) ? this.context.geometryBars() : [];
    let runtime = buildOverlayRuntimeData(drawing.tool, points, bars, drawing.text ?? undefined, drawing.settings, this.context.pointValue);
    runtime = { ...runtime, selected: drawing.id === this.focus.selected, style: drawing.style };
    const scale = this.chart.timeScale();
    if (runtime.levelValues) {
      runtime.projectedLevels = runtime.levelValues.map(value => {
        const y = this.series.priceToCoordinate(value);
        return y === null ? null : { x: 0, y };
      });
    }
    if (drawing.tool === "anchored_vwap") {
      const curve = createAnchoredVwapAccumulator(points, bars).points.flatMap(point => {
        if (point.value === null) return [];
        const x = scale.logicalToCoordinate(point.dataIndex as Logical), y = this.series.priceToCoordinate(point.value);
        return x === null || y === null ? [] : [{ x, y }];
      });
      runtime.projectedCurve = curve;
    }
    if (runtime.volumeProfile) {
      const profile = runtime.volumeProfile, y = (price: number) => this.series.priceToCoordinate(price) ?? 0;
      runtime.projectedVolumeProfile = {
        bins: profile.bins.map(bin => ({ low: bin.low, high: bin.high, top: y(bin.high), bottom: y(bin.low) })),
        poc: y(profile.pocPrice),
        valueAreaTop: y(profile.valueAreaHigh),
        valueAreaBottom: y(profile.valueAreaLow),
      };
    }
    const result = runtime.regression;
    if (result) {
      const range = scale.getVisibleLogicalRange();
      const end = result.settings.extendRight && range ? Math.max(result.toIndex, Math.ceil(range.to)) : result.toIndex;
      const segment = (offset: number) => [result.fromIndex, end].map(index => ({
        x: scale.logicalToCoordinate(index as Logical) ?? 0, y: this.series.priceToCoordinate(regressionValueAt(result, index) + offset) ?? 0,
      })) as [OverlayPixelPoint, OverlayPixelPoint];
      runtime.projectedRegression = {
        base: segment(0),
        ...(result.settings.upperEnabled ? { upper: segment(result.sigma * result.settings.upperDeviation) } : {}),
        ...(result.settings.lowerEnabled ? { lower: segment(-result.sigma * result.settings.lowerDeviation) } : {}),
      };
    }
    return runtime;
  }

  /** Every anchor of the focused drawing on both axes, like TradingView; horizontal lines always show their price. */
  private axisViews(): void {
    this.priceViews = []; this.timeViews = [];
    const focus = this.focus.selected ?? this.focus.hovered;
    const placedY: number[] = [];
    for (const surface of this.surfaces) {
      const { drawing } = surface, focused = drawing.id === focus;
      const horizontal = drawing.tool === "hline" || drawing.tool === "horizontal_ray";
      if (!focused && !(horizontal && drawing.settings.showPriceLabels !== false)) continue;
      const back = focused ? this.context.colors.accent : drawing.style.color ?? this.context.colors.series[0];
      // A continuous stroke holds hundreds of samples: like its two anchors, only its ends are labelled, so the scales
      // stay readable; every other tool labels each point as before.
      const labelled = overlayInteraction(drawing.tool) === "continuous" && drawing.points.length > 2
        ? [0, drawing.points.length - 1] : drawing.points.map((_, index) => index);
      for (const index of labelled) {
        const point = drawing.points[index];
        const y = this.series.priceToCoordinate(point.price);
        if (y === null || placedY.some(prev => Math.abs(prev - y) < 18)) continue;
        placedY.push(y);
        this.priceViews.push(new AxisLabel(y, this.context.formatPrice(point.price), back));
      }
      if (focused && !horizontal) for (const index of labelled) {
        this.timeViews.push(new AxisLabel(surface.pixels[index].x, this.context.formatTime(drawing.points[index].time), back));
      }
    }
  }
}

export function onScreen(figures: OverlayGeometryFigure[], pixels: OverlayPixelPoint[], width: number, height: number): boolean {
  if (pixels.some(point => point.x >= -50 && point.x <= width + 50 && point.y >= -50 && point.y <= height + 50)) return true;
  // A line or rect crossing the screen with anchors outside still shows: keep anything whose bounding box intersects viewport.
  for (const figure of figures) {
    if (figure.type === "rect") {
      const { x, y, width: w, height: h } = figure.attrs as { x: number; y: number; width: number; height: number };
      const left = Math.min(x, x + w), right = Math.max(x, x + w);
      const top = Math.min(y, y + h), bottom = Math.max(y, y + h);
      if (right >= 0 && left <= width && bottom >= 0 && top <= height) return true;
      continue;
    }
    if (figure.type === "circle") {
      const { x, y, r } = figure.attrs as { x: number; y: number; r: number };
      if (x + r >= 0 && x - r <= width && y + r >= 0 && y - r <= height) return true;
      continue;
    }
    const coordinates = (figure.attrs.coordinates as OverlayPixelPoint[] | undefined) ?? [{ x: Number(figure.attrs.x), y: Number(figure.attrs.y) }];
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const point of coordinates) { minX = Math.min(minX, point.x); maxX = Math.max(maxX, point.x); minY = Math.min(minY, point.y); maxY = Math.max(maxY, point.y); }
    if (maxX >= 0 && minX <= width && maxY >= 0 && minY <= height) return true;
  }
  return false;
}

class AxisLabel implements ISeriesPrimitiveAxisView {
  constructor(private readonly at: number, private readonly label: string, private readonly back: string) {}
  coordinate() { return this.at; }
  text() { return this.label; }
  textColor() { return contrastInk(this.back); }
  backColor() { return this.back; }
  visible() { return true; }
  tickVisible() { return true; }
}

const DASHES = { dashed: [6, 4], dotted: [1.5, 3] } as const;

class DrawingRenderer implements IPrimitivePaneRenderer {
  constructor(private readonly surfaces: Surface[], private readonly focus: DrawingFocus, private readonly colors: ChartColors,
              private readonly anchor: OverlayPixelPoint | null = null) {}

  draw(target: CanvasRenderingTarget2D) {
    target.useMediaCoordinateSpace(({ context }) => {
      context.save();
      context.lineCap = "round"; context.lineJoin = "round";
      for (const surface of this.surfaces) this.paint(context, surface);
      if (this.anchor) this.paintAnchor(context, this.anchor);
      context.restore();
    });
  }

  /** The magnet's point: a small accent ring with a one-pixel dot, pixel-aligned so it stays crisp at any zoom. */
  private paintAnchor(context: CanvasRenderingContext2D, at: OverlayPixelPoint) {
    const x = Math.round(at.x), y = Math.round(at.y);
    context.save();
    context.setLineDash([]);
    context.beginPath(); context.arc(x + 0.5, y + 0.5, 4, 0, Math.PI * 2);
    context.lineWidth = 1.5; context.strokeStyle = this.colors.accent; context.stroke();
    context.fillStyle = this.colors.accent; context.fillRect(x, y, 1, 1);
    context.restore();
  }

  private paint(context: CanvasRenderingContext2D, surface: Surface) {
    const { drawing, figures, handles } = surface;
    const style = drawing.style;
    const color = style.color ?? this.colors.series[0];
    const width = style.lineWidth ?? (drawing.tool === "fib" || drawing.tool === "fib_extension" ? 1 : 2);
    const fill = style.fillColor ?? color, opacity = style.fillOpacity ?? 0.15;
    const levelled = LEVEL_TOOLS.has(drawing.tool);
    for (const figure of figures) {
      const styles = figure.styles ?? {};
      const level = levelled && figure.key ? /^(?:level|background):(.+)$/.exec(figure.key)?.[1] : undefined;
      const stroke = (styles.color as string | undefined) ?? (level !== undefined && LEVEL_COLORS[level] ? tokenValue(LEVEL_COLORS[level]) : color);
      // A figure may carry its own fill opacity (the volume profile's rows), else its drawing's.
      const figureOpacity = typeof styles.opacity === "number" ? styles.opacity : undefined;
      context.strokeStyle = stroke;
      context.lineWidth = (styles.size as number | undefined) ?? width;
      const dashed = styles.style === "dashed" ? (styles.dashedValue as number[] | undefined) ?? DASHES.dashed : style.lineStyle && style.lineStyle !== "solid" ? DASHES[style.lineStyle] : [];
      context.setLineDash(dashed as number[]);
      switch (figure.type) {
        case "line": {
          const points = figure.attrs.coordinates as OverlayPixelPoint[];
          context.beginPath();
          points.forEach((point, index) => index ? context.lineTo(point.x, point.y) : context.moveTo(point.x, point.y));
          context.stroke();
          break;
        }
        case "polygon": {
          const points = figure.attrs.coordinates as OverlayPixelPoint[];
          context.beginPath();
          points.forEach((point, index) => index ? context.lineTo(point.x, point.y) : context.moveTo(point.x, point.y));
          context.closePath();
          context.fillStyle = (styles.color as string | undefined) ?? withAlpha(fill, figureOpacity ?? (drawing.tool === "highlighter" ? 0.35 : opacity));
          context.fill();
          if (drawing.tool !== "brush" && drawing.tool !== "highlighter") context.stroke();
          else if (drawing.tool === "brush") { context.fillStyle = color; context.fill(); }
          break;
        }
        case "rect": {
          const { x, y, width: w, height: h } = figure.attrs as { x: number; y: number; width: number; height: number };
          const backColor = level !== undefined ? (LEVEL_COLORS[level] ? tokenValue(LEVEL_COLORS[level]) : fill) : (styles.color as string | undefined) ?? fill;
          if (styles.style !== "stroke") { context.fillStyle = withAlpha(backColor, figureOpacity ?? (level !== undefined ? 0.12 : opacity)); context.fillRect(x, y, w, h); }
          // A position tool hides its boxes' outlines with {stroke:false}; levels draw no outline of their own.
          if (level === undefined && styles.stroke !== false) context.strokeRect(x, y, w, h);
          break;
        }
        case "circle": {
          const { x, y, r } = figure.attrs as { x: number; y: number; r: number };
          context.beginPath(); context.arc(x, y, r, 0, Math.PI * 2); context.fillStyle = color; context.fill();
          break;
        }
        case "text": {
          const { x, y, text, align, baseline, angle } = figure.attrs as { x: number; y: number; text: string; align?: CanvasTextAlign; baseline?: CanvasTextBaseline; angle?: number };
          context.font = `${style.fontStyle === "italic" ? "italic " : ""}${style.fontWeight ?? 400} ${style.fontSize ?? 12}px ${this.colors.font}`;
          context.fillStyle = (styles.color as string | undefined) ?? style.textColor ?? stroke;
          context.textAlign = align ?? "left"; context.textBaseline = baseline ?? "bottom";
          // A line's text turns with the line about its anchor.
          context.save(); context.translate(x, y); context.rotate(angle ?? 0);
          context.fillText(text, 0, 0);
          context.restore();
          break;
        }
      }
    }
    context.setLineDash([]);
    const focused = drawing.id === this.focus.selected || drawing.id === this.focus.hovered;
    if (!focused) return;
    if (POSITION_TOOLS.has(drawing.tool)) { this.paintPositionEdges(context, surface); return; }
    for (const handle of handles) {
      const hot = drawing.id === this.focus.hovered && this.focus.hoveredHandle === handle.id;
      context.beginPath(); context.arc(handle.point.x, handle.point.y, hot ? 6 : 5, 0, Math.PI * 2);
      context.fillStyle = hot ? this.colors.accent : this.colors.handleFill; context.fill();
      context.lineWidth = 1.5; context.strokeStyle = this.colors.accent; context.stroke();
    }
  }

  /** A position tool shows no round anchors: selection or hover outlines its four draggable edges, and the hovered edge is
      drawn in the accent colour and a little thicker, so the box reads as one shape whose sides can be dragged. */
  private paintPositionEdges(context: CanvasRenderingContext2D, { drawing, pixels }: Surface) {
    if (pixels.length < 3) return;
    const [entry, target, stop] = pixels;
    const left = Math.min(entry.x, target.x, stop.x), right = Math.max(entry.x, target.x, stop.x);
    const top = Math.min(target.y, stop.y), bottom = Math.max(target.y, stop.y);
    const lines: Record<OverlayEdge, [OverlayPixelPoint, OverlayPixelPoint]> = {
      top: [{ x: left, y: target.y }, { x: right, y: target.y }],
      bottom: [{ x: left, y: stop.y }, { x: right, y: stop.y }],
      left: [{ x: entry.x, y: top }, { x: entry.x, y: bottom }],
      // The right side is the box's rightmost column, matching the right edge handle even when the three times disagree.
      right: [{ x: right, y: top }, { x: right, y: bottom }],
    };
    const hot = drawing.id === this.focus.hovered ? this.focus.hoveredHandle : null;
    context.setLineDash([]);
    for (const edge of ["top", "bottom", "left", "right"] as const) {
      const [start, end] = lines[edge], hovered = hot === `derived:edge:${edge}`;
      context.beginPath(); context.moveTo(start.x, start.y); context.lineTo(end.x, end.y);
      context.lineWidth = hovered ? 2 : 1;
      context.strokeStyle = hovered ? this.colors.accent : withAlpha(this.colors.accent, 0.45);
      context.stroke();
    }
  }
}
