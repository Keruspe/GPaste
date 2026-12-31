// SPDX-FileCopyrightText: 2026 Marc-Antoine Perennou <Marc-Antoine@Perennou.com>
// SPDX-License-Identifier: BSD-2-Clause

// Execute the shipped history row with doubles for St, Clutter and the client:
// what it shows of a long item, what it acts on while a new one is on its way,
// where the menu key reaches it, and what a failed read leaves in the journal.
// Not Shell rendering.
const assert = require('node:assert/strict');
const vm = require('node:vm');
const {Signals, loadShipped, runShipped, runSuite, settle} = require('./suite.cjs');

const errors = [];
const debugged = [];

class Text {
    set_text(text) { this.text = text; }
}

class PopupMenuItem extends Signals {
    static get_binding_pool() { return {install_closure() {}}; }

    constructor() {
        super();
        this.label = {clutter_text: new Text(), set_x_expand() {}, set_style() {}, get_preferred_height: () => [0, 16]};
        this.layout_manager = {spacing: 6};
        this._children = [];
    }

    // A box layout's: the label's 500 pixels, and every child shown after it.
    vfunc_get_preferred_width(forHeight) {
        const shown = this._children.filter(child => child.visible);

        return [30, shown.reduce((width, child) => width + child.get_preferred_width(forHeight)[1] + this.layout_manager.spacing, 500)];
    }

    queue_relayout() {}
    insert_child_below() {}
    add_child(child) { this._children.push(child); }
    add_action() {}
    remove_child() {}
    show() { this.visible = true; }
    hide() { this.visible = false; }
    contains() { return false; }
    activate() { this.activated = true; }
    destroy() {}
}

class Button extends Signals {
    setUuid(uuid) { this.uuid = uuid; }
    setFavourite(favourite) { this.favourite = favourite; }
    get_preferred_width() { return [16, 16]; }
}

const context = vm.createContext({
    console: {error: e => errors.push(e), debug: message => debugged.push(message)},
    PopupMenuItem,
    GObject: {registerClass: (meta, klass) => klass, TYPE_STRING: 0, TYPE_BOOLEAN: 1},
    Clutter: {
        KEY_BackSpace: 0, KEY_Delete: 1, EVENT_STOP: true, BUTTON_SECONDARY: 3,
        ActorAlign: {CENTER: 0},
        ClickGesture: class extends Signals {},
    },
    St: {Label: class {}, Bin: class {}, Icon: class {}, Widget: class {}},
    Pango: {EllipsizeMode: {END: 3}},
    Gio: {BytesIcon: {new: () => null}},
    GPaste: {
        ItemKind: {TEXT: 0, IMAGE: 1, COLOR: 2},
        UTIL_SHOWN_CHARS: 1000,
    },
    global: {stage: {connect: () => 1, disconnect() {}, get_key_focus: () => null}},
    GPasteDeleteButton: Button,
    GPasteFavouriteButton: Button,
    replaceCancellable: previous => {
        previous?.cancel();
        return {cancel() { this.cancelled = true; }, is_cancelled() { return !!this.cancelled; }};
    },
    awaitReply: async (cancellable, call) => {
        const reply = await call;
        return [!cancellable.is_cancelled(), reply];
    },
    logFailure: finish => ({finish}),
    debugFailure: e => debugged.push(e.message),
});
// The shipped helper the row asks its width of.
runShipped(context, 'dependencies.js', 'widthWithoutRevealed');
loadShipped(context, {Item: 'GPasteItem'});

// How many times a row read an item's whole value, which a text's row has no
// need of: it is drawn from the line libgpaste cuts.
let valuesRead = 0;

function item(uuid, value, kind = 0, favourite = false) {
    return {
        get_uuid: () => uuid,
        get_value: () => { ++valuesRead; return value; },
        // libgpaste's cut, by characters (/util/display-line): what the row
        // asks of it is what is checked here.
        get_display_line: size => {
            const chars = [...value];
            return size > 0 && chars.length > size ? `${chars.slice(0, size).join('')}…` : value;
        },
        is_favourite: () => favourite,
        get_kind: () => kind,
    };
}

// A client whose items the test hands out, and which records what is sent.
function client() {
    return {
        sent: [],
        pending: null,
        get_item_at_index(index, cancellable) {
            this.cancellable = cancellable;
            return new Promise((resolve, reject) => { this.pending = {resolve, reject}; });
        },
        get_item(uuid, cancellable) {
            this.cancellable = cancellable;
            return new Promise((resolve, reject) => { this.pending = {resolve, reject}; });
        },
        select(uuid, cancellable, callback) { this.sent.push({method: 'select', uuid, callback}); },
        get_image() { return Promise.resolve(this.png); },
        delete_item(uuid, cancellable, callback) { this.sent.push({method: 'delete_item', uuid, callback}); },
    };
}

async function filled(row, bus, uuid, value, kind = 0, favourite = false) {
    bus.pending.resolve(item(uuid, value, kind, favourite));
    await settle();
}

runSuite('Item', async () => {
    // Text past element-size is cut with an ellipsis, and a larger size shows
    // more of it again, without the item being read again; 0 shows all of it, up to what a row could show.
    {
        const bus = client();
        const row = new context.Item(bus, 5, 1, 1);

        await filled(row, bus, 'a', 'abcdefghij');
        assert.equal(row.label.clutter_text.text, 'abcde…');
        assert.equal(valuesRead, 0);
        row.setTextSize(8);
        assert.equal(row.label.clutter_text.text, 'abcdefgh…');
        row.setTextSize(0);
        assert.equal(row.label.clutter_text.text, 'abcdefghij');
        row.setTextSize(20);
        assert.equal(row.label.clutter_text.text, 'abcdefghij');
        // All of it, but no more than a row could ever show: the label lays
        // the whole of what it is handed out, on GNOME Shell's main thread.
        row.setTextSize(0);
        row.refresh();
        await filled(row, bus, 'a', 'x'.repeat(100000));
        assert.equal(row.label.clutter_text.text, `${'x'.repeat(1000)}…`);
    }

    // The pin and the bin a look at the row shows take the label's room, not
    // the menu's, which is as wide as its widest row: the row asks for the
    // width it asked for without them. A pinned item's star, a badge either
    // way, counts in both.
    {
        const bus = client();
        const row = new context.Item(bus, 50, 1, 1);
        const looked = () => {
            row.hover = true;
            row.emit('notify::hover');
            assert.equal(row._deleteItem.visible, true);
            assert.equal(row._favouriteItem.visible, true);
        };
        const unlooked = () => {
            row.hover = false;
            row.emit('notify::hover');
            assert.equal(row._deleteItem.visible, false);
        };
        // Copied out of the context the row runs in, whose arrays are not this
        // one's.
        const width = () => [...row.vfunc_get_preferred_width(-1)];

        await filled(row, bus, 'a', 'abc');
        assert.deepEqual(width(), [30, 500]);
        looked();
        assert.deepEqual(width(), [30, 500]);
        unlooked();

        row.refresh();
        await filled(row, bus, 'a', 'abc', 0, true);
        assert.equal(row._favouriteItem.visible, true);
        assert.deepEqual(width(), [30, 522]);
        looked();
        assert.deepEqual(width(), [30, 522]);
        unlooked();
    }

    // Rebound to another uuid, the row selects and deletes nothing until that
    // item is what it shows; then it acts on it, saying so in the log if the
    // daemon refuses.
    {
        const bus = client();
        const row = new context.Item(bus, 50, 1, -1, 'first');

        await filled(row, bus, 'first', 'first');
        row.setUuid('next');
        row.activate();
        row._delete();
        assert.deepEqual(bus.sent, []);
        assert.equal(row.activated, undefined);

        await filled(row, bus, 'next', 'next');
        row.activate();
        row._delete();
        assert.deepEqual(bus.sent.map(({method, uuid, callback}) => [method, uuid, callback.finish]),
            [['select', 'next', 'select_finish'], ['delete_item', 'next', 'delete_item_finish']]);
        assert.equal(row.activated, true);
    }

    // Rebound to a position, as the history list rebinds its rows, it acts on
    // nothing until the item there is what it shows; a reply a newer binding
    // overtook paints nothing, whether that binding is to a position or to a
    // uuid; and destroyed, the read it has out is cancelled.
    {
        const bus = client();
        const row = new context.Item(bus, 50, 1, -1, 'first');

        await filled(row, bus, 'first', 'first');
        row.setIndex(2);
        row.activate();
        row._delete();
        assert.deepEqual(bus.sent, []);

        const overtaken = bus.pending;

        row.setIndex(3);
        overtaken.resolve(item('older', 'stale'));
        await settle();
        assert.notEqual(row.label.clutter_text.text, 'stale');
        assert.equal(row.uuid, null);

        row.setUuid('older');

        const stale = bus.pending;

        row.setUuid('newer');
        stale.resolve(item('older', 'stale'));
        await settle();
        assert.notEqual(row.label.clutter_text.text, 'stale');

        row.destroy();
        assert.equal(bus.cancellable.is_cancelled(), true);
    }

    // Rebound, a row stops showing the pin of the item it held, as it stops
    // answering for it: the star a look keeps revealed meanwhile is an empty
    // one.
    {
        const bus = client();
        const row = new context.Item(bus, 50, 1, 1);

        await filled(row, bus, 'pinned', 'pinned', 0, true);
        row.hover = true;
        row.emit('notify::hover');
        assert.equal(row._favouriteItem.favourite, true);
        row.setIndex(2);
        assert.equal(row._favouriteItem.visible, true);
        assert.equal(row._favouriteItem.uuid, null);
        assert.equal(row._favouriteItem.favourite, false);
    }

    // The menu key on the row's star or bin, which St emits popup-menu on,
    // opens the row's actions as it does on the row.
    {
        const bus = client();
        const row = new context.Item(bus, 50, 1, 1);
        const asked = [];

        row.connect('actions', (actor, uuid, fromKeyboard) => asked.push([uuid, fromKeyboard]));
        await filled(row, bus, 'text', 'text');
        row._favouriteItem.emit('popup-menu');
        row._deleteItem.emit('popup-menu');
        assert.deepEqual(asked, [['text', true], ['text', true]]);
    }

    // Only a text row has actions to offer: one of another kind opens nothing
    // rather than a row of buttons that cannot act on it.
    {
        const bus = client();
        const row = new context.Item(bus, 50, 1, 1);
        const asked = [];

        row.connect('actions', (actor, uuid, fromKeyboard) => asked.push([uuid, fromKeyboard]));
        await filled(row, bus, 'colour', '#336699', 2);
        row.emit('popup-menu');
        row._favouriteItem.emit('popup-menu');
        assert.deepEqual(asked, []);
    }

    // An image is previewed while its row is looked at, from when its bytes are
    // there to when either is over, and once for each: a row bound to another
    // item or destroyed gives its preview up, and one that is no image, or with
    // the previews turned off, never asks for one.
    {
        const bus = client();
        const row = new context.Item(bus, 50, 1, 1);
        const asked = [];
        const look = looked => {
            row.hover = looked;
            row.emit('notify::hover');
        };

        bus.png = {};
        row.connect('preview', (_row, previewed) => asked.push(previewed));
        row.setImagesPreview(true, 25);

        look(true);
        assert.deepEqual(asked, []);
        await filled(row, bus, 'image', '', context.GPaste.ItemKind.IMAGE);
        assert.deepEqual(asked, [true]);
        assert.equal(row.image, bus.png);
        row.active = true;
        row.emit('notify::active');
        look(false);
        assert.deepEqual(asked, [true]);
        row.active = false;
        row.emit('notify::active');
        assert.deepEqual(asked, [true, false]);

        look(true);
        row.setIndex(2);
        await filled(row, bus, 'text', 'text');
        assert.deepEqual(asked, [true, false, true, false]);
        assert.equal(row.image, null);

        row.setIndex(1);
        await filled(row, bus, 'image', '', context.GPaste.ItemKind.IMAGE);
        row.setImagesPreview(false, 25);
        assert.deepEqual(asked.splice(0), [true, false, true, false, true, false]);

        row.setImagesPreview(true, 25);
        await settle();
        row.destroy();
        assert.deepEqual(asked, [true, false]);
    }

    // A read failing for a row is said at debug level, not as an error.
    {
        const bus = client();
        const row = new context.Item(bus, 50, 1, 1);

        bus.pending.reject(new Error('INVALID_INDEX'));
        await settle();
        assert.deepEqual(errors, []);
        assert.deepEqual(debugged, ['INVALID_INDEX']);
        assert.ok(row);
    }

    // The star asks for the other state, either way, and logs a refusal, the
    // row's sibling file read the same way.
    {
        const sent = [];
        const starContext = vm.createContext({
            _: text => text,
            GObject: {registerClass: klass => klass},
            St: {
                Button: class { constructor() {} },
                Icon: class {},
            },
            logFailure: finish => ({finish}),
        });
        loadShipped(starContext, {Star: 'GPasteFavouriteButton'}, 'favouriteButton.js');

        const star = new starContext.Star({set_favourite: (uuid, favourite, cancellable, callback) => sent.push([uuid, favourite, callback.finish])}, 'pinned');

        star.vfunc_clicked();
        star.setFavourite(true);
        star.vfunc_clicked();
        assert.deepEqual(sent, [['pinned', true, 'set_favourite_finish'], ['pinned', false, 'set_favourite_finish']]);
    }

    console.log('Item: text bound, what the row acts on, the menu key and quiet failures passed');
});
