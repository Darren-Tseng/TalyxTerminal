import { t } from "../i18n";
/* The long-press value tooltip: a small glass card beside the pointer with the bar's time, OHLC, change and volume.
   Rendered by ChartCell from the binding's long-press callback; it never takes the pointer. */
import { valueTooltipPlacement, type ValueTooltipTip } from "./longPress";

export function ValueTooltip({ tip, width, height, tickVolume }: {
  tip: ValueTooltipTip;
  width: number;
  height: number;
  tickVolume?: boolean;
}) {
  const placement = valueTooltipPlacement(tip, { width, height });
  const { content } = tip;
  return <div className="tx-glass chart-value-tooltip" role="tooltip" style={{ left: `${placement.left}px`, top: `${placement.top}px` }}>
    <div className="chart-value-tooltip-time">{content.timeText}</div>
    <div className="chart-value-tooltip-grid">
      <span>{t("Open")}</span><span>{content.open}</span>
      <span>{t("High")}</span><span>{content.high}</span>
      <span>{t("Low")}</span><span>{content.low}</span>
      <span>{t.c("price", "Close")}</span><span>{content.close}</span>
      <span>{t("Change")}</span>
      <span className="chart-value-tooltip-change" data-direction={content.changeDirection ?? undefined}>
        {content.change}{content.changePercent ? ` (${content.changePercent})` : ""}
      </span>
      <span>{tickVolume ? t("Tick volume") : t("Volume")}</span><span>{content.volume ?? "—"}</span>
    </div>
  </div>;
}
