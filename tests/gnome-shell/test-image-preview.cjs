// SPDX-FileCopyrightText: 2026 Marc-Antoine Perennou <Marc-Antoine@Perennou.com>
// SPDX-License-Identifier: BSD-2-Clause

// Execute the shipped image preview with doubles for St, GdkPixbuf and the
// layout: when it shows and hides, the size it asks for and where it goes. Not
// Shell rendering.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {loadShipped, runSuite} = require('./suite.cjs');

const timers = new Map();
const decodes = [];
const debugged = [];
const theme = {scaleFactor: 1};
const area = {x: 0, y: 30, width: 1600, height: 870};
let nextId = 1;

class Actor {
    constructor(props) { Object.assign(this, props); }
    hide() { this.visible = false; }
    show() { this.visible = true; }
    destroy() { this.destroyed = true; if (this.parent) this.parent._child = null; }
    get child() { return this._child ?? null; }
    set child(child) { this._child = child; child.parent = this; }
    get_preferred_size() { return [0, 0, this.child.width + 16, this.child.height + 16]; }
    set_position(x, y) { this.position = [x, y]; }
}

const box = (x, y, width, height, mapped = true) => ({
    mapped,
    get_transformed_position: () => [x, y],
    get_transformed_size: () => [width, height],
});

const context = vm.createContext({
    Main: {
        uiGroup: {add_child() {}, set_child_above_sibling() {}},
        layoutManager: {findIndexForActor: () => 0, getWorkAreaForMonitor: () => area},
    },
    Cogl: {PixelFormat: {RGBA_8888: 'rgba', RGB_888: 'rgb'}},
    GdkPixbuf: {
        Pixbuf: {
            new_from_stream_at_scale_async: (stream, width, height, keep, cancellable, callback) =>
                decodes.push({width, height, cancellable, callback}),
            new_from_stream_finish: result => {
                if (result instanceof Error)
                    throw result;
                return result;
            },
        },
    },
    Gio: {MemoryInputStream: {new_from_bytes: bytes => bytes}},
    GLib: {
        PRIORITY_DEFAULT: 0,
        Bytes: {new_from_bytes: (png, offset, length) => ({toArray: () => png.data.subarray(offset, offset + length)})},
        Source: {remove: id => timers.delete(id), set_name_by_id() {}},
        timeout_add_once: (priority, delay, callback) => {
            timers.set(nextId, callback);
            return nextId++;
        },
    },
    St: {
        Bin: Actor,
        Widget: Actor,
        ThemeContext: {get_for_stage: () => theme},
        ImageContent: {new_with_preferred_size: () => ({set_bytes(...args) { this.set = args; }})},
    },
    global: {stage: {context: {get_backend: () => ({get_cogl_context: () => null})}}},
    debugFailure: e => debugged.push(e.message),
    replaceCancellable: previous => {
        previous?.cancel();
        return {cancel() { this.cancelled = true; }, is_cancelled() { return !!this.cancelled; }};
    },
});
loadShipped(context, {Preview: 'GPasteImagePreview', pngDimensions: 'pngDimensions', placeBeside: 'placeBeside'});

function png(width, height, size = 64) {
    const data = Buffer.alloc(size);

    if (size >= 24) {
        data.writeUInt32BE(width, 16);
        data.writeUInt32BE(height, 20);
    }
    return {data, get_size: () => size};
}

function elapse() {
    const due = [...timers.values()];

    timers.clear();
    due.forEach(callback => callback());
}

const pixbuf = (width, height) => ({width, height, has_alpha: true, rowstride: width * 4, read_pixel_bytes: () => null});

runSuite('ImagePreview', async () => {
    assert.deepEqual([...context.pngDimensions(png(1456, 712))], [1456, 712]);
    assert.equal(context.pngDimensions(png(0, 712)), null);
    assert.equal(context.pngDimensions(png(1, 1, 23)), null);

    // On the roomier side, level with the row, and never out of the work area.
    const place = (menu, row) => [...context.placeBeside(area, menu, row, 416, 216, 6)];

    assert.deepEqual(place({x: 1032, width: 560}, {y: 300, height: 40}), [610, 212]);
    assert.deepEqual(place({x: 8, width: 560}, {y: 300, height: 40}), [574, 212]);
    assert.deepEqual(place({x: 1032, width: 560}, {y: 40, height: 40}), [610, 30]);
    assert.deepEqual(place({x: 1032, width: 560}, {y: 860, height: 40}), [610, 684]);

    const menu = box(1032, 40, 560, 700);
    const row = box(1039, 300, 548, 40);
    const other = box(1039, 340, 548, 40);
    const preview = new context.Preview(menu);
    const actor = preview._actor;

    // Nothing is decoded for a row merely crossed.
    preview.show(row, png(1456, 712));
    assert.equal(decodes.length, 0);
    preview.hide(row);
    elapse();
    assert.equal(decodes.length, 0);

    // Capped with its aspect kept, and shown once decoded.
    preview.show(row, png(1456, 712));
    elapse();
    assert.deepEqual([decodes[0].width, decodes[0].height], [400, 196]);
    assert.equal(actor.visible, false);
    decodes[0].callback(null, pixbuf(400, 196));
    assert.equal(actor.visible, true);
    assert.deepEqual([actor.child.width, actor.child.height], [400, 196]);
    assert.deepEqual(actor.position, [610, 214]);

    // Another row's leaving is not this one's.
    preview.hide(other);
    assert.equal(actor.visible, true);

    // Moving on drops the image, and a decode landing late shows nothing.
    preview.show(other, png(100, 2000));
    assert.equal(actor.visible, false);
    assert.equal(actor.child, null);
    elapse();
    assert.deepEqual([decodes[1].width, decodes[1].height], [20, 400]);
    preview.hide(other);
    decodes[1].callback(null, pixbuf(20, 400));
    assert.equal(actor.visible, false);

    // A small one is not enlarged but by the UI scale factor, which the pixels
    // it has are not decoded past.
    theme.scaleFactor = 2;
    preview.show(row, png(50, 30));
    elapse();
    assert.deepEqual([decodes[2].width, decodes[2].height], [50, 30]);
    decodes[2].callback(null, pixbuf(50, 30));
    assert.deepEqual([actor.child.width, actor.child.height], [100, 60]);
    theme.scaleFactor = 1;

    // No room on either side: no preview.
    const wide = new context.Preview(box(20, 40, 1560, 700));

    wide.show(row, png(1456, 712));
    elapse();
    assert.equal(decodes.length, 3);

    // A row gone from the screen, or bytes nothing decodes, show nothing.
    preview.show(box(0, 0, 0, 0, false), png(10, 10));
    elapse();
    decodes[3].callback(null, pixbuf(10, 10));
    assert.equal(actor.visible, false);
    preview.show(row, png(10, 10));
    elapse();
    decodes[4].callback(null, new Error('unreadable'));
    assert.equal(actor.visible, false);
    assert.deepEqual(debugged, ['unreadable']);

    preview.show(row, png(10, 10));
    preview.destroy();
    assert.equal(timers.size, 0);
    assert.equal(actor.destroyed, true);

    console.log('ImagePreview: delay, size, place and teardown passed');
});
