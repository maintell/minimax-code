import { BaseWindow } from "electron";
// A portal window displays its owner's document. Window menu commands belong to that owner.
export let menuWindowOwners = new WeakMap();
export let bunnyIslandHideActions = new WeakMap();
export function getFocusedMenuWindow() {
    const focused = BaseWindow.getFocusedWindow();
    return focused && (menuWindowOwners.get(focused) ?? focused);
}
