// SPDX-FileCopyrightText: 2026 Marc-Antoine Perennou <Marc-Antoine@Perennou.com>
// SPDX-License-Identifier: BSD-2-Clause

import * as Main from 'resource:///org/gnome/shell/ui/main.js';

import Cogl from 'gi://Cogl';
import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {debugFailure, replaceCancellable} from './dependencies.js';

// Largest dimension of the preview, the graphical tool's own cap
// (G_PASTE_UI_ITEM_PREVIEW_SIZE), and the least worth showing in the room a
// narrow monitor leaves beside the menu.
const MAX_SIZE = 400;
const MIN_SIZE = 64;
// Between the menu and the preview, and between the preview and its own edge.
const GAP = 6;
const PADDING = 8;
// How long a row is looked at before its image shows, in milliseconds: crossing
// the list on the way to something else decodes nothing.
const DELAY = 250;

/**
 * The dimensions a PNG declares: its IHDR comes first, at a fixed offset.
 *
 * @param {GLib.Bytes} png the encoded image
 * @returns {number[] | null} its width and height, or null for no such header
 */
export function pngDimensions(png) {
    if (png.get_size() < 24)
        return null;

    // Those 8 bytes alone, rather than the whole image copied to the heap.
    const header = GLib.Bytes.new_from_bytes(png, 16, 8).toArray();
    const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
    const [width, height] = [view.getUint32(0), view.getUint32(4)];

    return width > 0 && height > 0 ? [width, height] : null;
}

/**
 * Where the preview goes: on the side of the menu with the most room, level
 * with its row, and within the work area.
 *
 * @param {{x: number, y: number, width: number, height: number}} area the work area
 * @param {{x: number, width: number}} menu the menu's extents
 * @param {{y: number, height: number}} row the row's extents
 * @param {number} width the preview's width
 * @param {number} height the preview's height
 * @param {number} gap what to leave between the menu and the preview
 * @returns {number[]} the position
 */
export function placeBeside(area, menu, row, width, height, gap) {
    const left = menu.x - area.x;
    const right = area.x + area.width - (menu.x + menu.width);
    const x = left > right ? menu.x - gap - width : menu.x + menu.width + gap;
    const y = row.y + (row.height - height) / 2;

    return [
        Math.round(x),
        Math.round(Math.max(area.y, Math.min(y, area.y + area.height - height))),
    ];
}

// The image of the row being looked at, larger than its thumbnail, beside the
// menu. One for the whole menu, and not reactive: the pointer is on the row, and
// the menu's grab leaves nothing outside it to interact with.
export class GPasteImagePreview {
    constructor(menuBox) {
        this._menuBox = menuBox;
        this._row = null;
        this._showId = 0;
        // The decode under way.
        this._decode = null;
        this._actor = new St.Bin({
            // The theme's own menu background.
            style_class: 'popup-menu-content',
            style: `padding: ${PADDING}px; margin: 0;`,
            reactive: false,
            visible: false,
        });
        Main.uiGroup.add_child(this._actor);
    }

    show(row, png) {
        this.clear();
        this._row = row;
        this._showId = GLib.timeout_add_once(GLib.PRIORITY_DEFAULT, DELAY, () => {
            this._showId = 0;
            this._present(row, png);
        });
        GLib.Source.set_name_by_id(this._showId, '[GPaste] image preview');
    }

    // Only for the row it is showing: the keyboard can leave one row after the
    // pointer has reached another.
    hide(row) {
        if (row === this._row)
            this.clear();
    }

    destroy() {
        this.clear();
        this._actor.destroy();
        this._actor = null;
    }

    clear() {
        if (this._showId) {
            GLib.Source.remove(this._showId);
            this._showId = 0;
        }
        this._decode?.cancel();
        this._row = null;
        this._actor.hide();
        // The decoded image goes with it.
        this._actor.child?.destroy();
    }

    _present(row, png) {
        const dimensions = pngDimensions(png);

        if (!dimensions)
            return;

        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const {area, menu} = this._surroundings();
        const room = Math.max(menu.x - area.x, area.x + area.width - menu.x - menu.width) / scaleFactor;
        const size = Math.min(MAX_SIZE, Math.floor(room - GAP - 2 * PADDING));

        if (size < MIN_SIZE)
            return;

        // Never enlarged, bar by the UI scale factor, as everything is.
        const scale = Math.min(1, size / Math.max(...dimensions));
        const [width, height] = dimensions.map(d => Math.max(1, Math.round(d * scale) * scaleFactor));
        const cancellable = this._decode = replaceCancellable(this._decode);

        // Not the St.Icon a row's thumbnail is: that one draws every image
        // square, whatever its aspect, which shows at this size. Decoded in a
        // thread, and to the size drawn.
        GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(
            Gio.MemoryInputStream.new_from_bytes(png),
            Math.min(width, dimensions[0]), Math.min(height, dimensions[1]), false,
            cancellable, (source, result) => {
                try {
                    const pixbuf = GdkPixbuf.Pixbuf.new_from_stream_finish(result);

                    if (!cancellable.is_cancelled())
                        this._draw(row, pixbuf, width, height);
                } catch (e) {
                    // An image no loader reads has no preview, as it has no
                    // thumbnail.
                    if (!cancellable.is_cancelled())
                        debugFailure(e);
                }
            });
    }

    _surroundings() {
        const [x] = this._menuBox.get_transformed_position();
        const [width] = this._menuBox.get_transformed_size();

        return {
            area: Main.layoutManager.getWorkAreaForMonitor(Main.layoutManager.findIndexForActor(this._menuBox)),
            menu: {x, width},
        };
    }

    _draw(row, pixbuf, width, height) {
        // Scrolled or closed away while it was decoding.
        if (!row.mapped)
            return;

        const content = St.ImageContent.new_with_preferred_size(width, height);

        content.set_bytes(
            global.stage.context.get_backend().get_cogl_context(),
            pixbuf.read_pixel_bytes(),
            pixbuf.has_alpha ? Cogl.PixelFormat.RGBA_8888 : Cogl.PixelFormat.RGB_888,
            pixbuf.width,
            pixbuf.height,
            pixbuf.rowstride);
        this._actor.child = new St.Widget({content, width, height});

        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const {area, menu} = this._surroundings();
        const [, y] = row.get_transformed_position();
        const [, rowHeight] = row.get_transformed_size();
        const [, , naturalWidth, naturalHeight] = this._actor.get_preferred_size();

        this._actor.set_position(...placeBeside(
            area, menu, {y, height: rowHeight}, naturalWidth, naturalHeight, GAP * scaleFactor));
        Main.uiGroup.set_child_above_sibling(this._actor, null);
        this._actor.show();
    }
}
