/* The desktop window has no system title bar: the shell's top bar is its title bar, and its presses move or resize the
   native window. A dialog opened from the bar (the settings gear) portals its content to the document body, but React
   still bubbles its pointer events up the component tree, so a drag of that dialog's title row would reach the bar's
   handler too. On a maximized window the native caption drag restores the window, so the whole app shrank while the
   settings window moved. Only a press the bar itself contains may move the window. */

export interface TitleBarTargets {
  /** Whether the bar element contains the pressed node (DOM containment, not React-tree containment). */
  contains(node: unknown): boolean;
}

/** Whether a press that reached the title bar belongs to the bar itself rather than to a dialog portalled out of it. */
export function pressBelongsToBar(bar: TitleBarTargets, target: unknown): boolean {
  return target != null && bar.contains(target);
}
