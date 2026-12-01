import { describe, expect, it } from "vitest";
import { DEFAULT_FAVORITES } from "../store";
import { clampFavoriteTools, favoriteDropIndex, favoriteToolsOf, isOverlayTool, reorderFavorites } from "./FavoriteTools";

describe("favorite drawing tools", () => {
  it("moves a tool to the places the pointer passed and keeps every other tool in order", () => {
    expect(reorderFavorites(["a", "b", "c", "d"], "a", 3)).toEqual(["b", "c", "d", "a"]);
    expect(reorderFavorites(["a", "b", "c", "d"], "d", 0)).toEqual(["d", "a", "b", "c"]);
    expect(reorderFavorites(["a", "b", "c", "d"], "b", 2)).toEqual(["a", "c", "b", "d"]);
    expect(reorderFavorites(["a", "b"], "b", 0)).toEqual(["b", "a"]);
    expect(reorderFavorites(["a", "b"], "x", 1)).toEqual(["a", "b"]);
    expect(reorderFavorites(["a", "b"], "a", 99)).toEqual(["b", "a"]);
  });

  it("drops a dragged tool where the pointer is, counting only the other tools' centres", () => {
    const items = [{ id: "a", center: 10 }, { id: "b", center: 30 }, { id: "c", center: 50 }];
    expect(favoriteDropIndex(items, "b", 0)).toBe(0);
    expect(favoriteDropIndex(items, "b", 20)).toBe(1);
    expect(favoriteDropIndex(items, "b", 40)).toBe(1);
    expect(favoriteDropIndex(items, "b", 60)).toBe(2);
    expect(favoriteDropIndex(items, "b", 99)).toBe(2);
  });

  it("keeps the floating bar inside its chart area", () => {
    const room = { width: 500, height: 400 }, size = { width: 100, height: 30 };
    expect(clampFavoriteTools({ x: 56, y: 8 }, size, room)).toEqual({ x: 56, y: 8 });
    expect(clampFavoriteTools({ x: -5, y: -9 }, size, room)).toEqual({ x: 0, y: 0 });
    expect(clampFavoriteTools({ x: 480, y: 390 }, size, room)).toEqual({ x: 400, y: 370 });
    expect(clampFavoriteTools({ x: 10, y: 10 }, { width: 600, height: 500 }, room)).toEqual({ x: 0, y: 0 });
  });

  it("shows the favorites this build knows, and nothing while the bar is hidden", () => {
    expect(isOverlayTool("trendline")).toBe(true);
    expect(isOverlayTool("line_brush")).toBe(true);
    expect(isOverlayTool("not_a_tool")).toBe(false);
    expect(favoriteToolsOf(["trendline", "gone", "hline"], { hidden: false })).toEqual(["trendline", "hline"]);
    expect(favoriteToolsOf(["trendline"], { hidden: true })).toEqual([]);
    expect(favoriteToolsOf(undefined, { hidden: false })).toEqual(DEFAULT_FAVORITES.drawingTools);
  });
});
