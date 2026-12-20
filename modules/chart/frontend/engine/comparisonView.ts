/* One comparison symbol on a chart (TradingView's Compare): a line on the price pane in its own colour. Its values are
   the backend's, one per main bar (that symbol's last close at or before the bar's time), so it uses the bars' times and
   another calendar never adds time to the axis. On the main price scale it reads in percent with the main series. */
import { LineSeries, type ISeriesApi } from "lightweight-charts";
import type { ChartView } from "./ChartView";
import type { ComparisonData } from "../feed";
import { seriesFormat } from "./precision";

export interface ComparisonPlacement { color: string; scaleId: string; visible: boolean }

export class ComparisonView {
  private readonly series: ISeriesApi<"Line", number>;
  private readonly stopWindow: () => void;

  constructor(private readonly view: ChartView, private readonly data: ComparisonData, placement: ComparisonPlacement) {
    this.series = view.chart.addSeries(LineSeries, {
      color: placement.color, lineWidth: 2, visible: placement.visible, priceScaleId: placement.scaleId, priceLineVisible: false,
      lastValueVisible: false, crosshairMarkerVisible: false, priceFormat: seriesFormat(data.priceFormat),
    }, view.pricePane);
    view.labels.attach(this.series);
    this.all();
    // The chart's series window moved: the same rows as the bars.
    this.stopWindow = view.onWindow(() => this.all());
  }

  /** One row's point, or null when the axis carries no time for it (a future slot the axis does not extend to). */
  private point(row: number) {
    const time = this.view.timeAtRow(row);
    if (time === null) return null;
    const value = this.data.value[row];
    return value === null || value === undefined ? { time } : { time, value };
  }

  /** Every row again (a replace, a new window): the rows the view's series window holds. */
  all(): void {
    const data = [];
    for (let row = this.view.firstRow; row < this.view.lastRow; row++) {
      const point = this.point(row);
      if (point) data.push(point);
    }
    this.series.setData(data);
  }

  /** Rows from `from` on changed (the forming bar, bars that just closed); drawn on the next frame, after the bars. */
  changed(from: number): void { this.dirtyFrom = Math.min(this.dirtyFrom, from); this.view.schedule(this.flush); }
  private dirtyFrom = Infinity;

  private readonly flush = () => {
    const from = Math.max(this.view.firstRow, this.dirtyFrom), rows = this.view.lastRow;
    this.dirtyFrom = Infinity;
    // Each update walks the whole series (Lightweight Charts 5.3): many rows at once are set together.
    if (rows - from > 8) { this.all(); return; }
    for (let row = from; row < rows; row++) {
      const point = this.point(row);
      if (point) this.series.update(point, true);
    }
  };

  dispose(): void { this.stopWindow(); this.view.removeSeries(this.series); }
}
