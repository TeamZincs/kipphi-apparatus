import { beforeAll, describe, expect, it } from "bun:test";
import { Window } from "happy-dom";

import {
    Chart,
    JudgeLine,
    Note,
    NoteType,
    Op,
    TC,
    type ChartDataRPE,
    type PhiraExtraJson,
    type TimeT,
} from "kipphi";

import type { NotesEditor } from "./notesEditor";
import { SelectionManager } from "./selectionManager";

const rpeChart = {
    BPMList: [{ bpm: 120, startTime: [0, 0, 1] }],
    META: {
        RPEVersion: 3,
        background: "",
        illustration: "",
        charter: "",
        composer: "",
        id: "",
        level: "",
        name: "notes drag test",
        offset: 0,
        song: "",
    },
    judgeLineGroup: ["Default"],
    judgeLineList: [],
    chartTime: 0,
    kpaChartTime: 0,
    multiLineString: "",
    multiScale: 1,
} as unknown as ChartDataRPE;

const extraJson: PhiraExtraJson = {
    bpm: [{ time: [0, 0, 1], bpm: 120 }],
    effects: [],
    videos: [],
};

const makeChart = () => Chart.fromRPEJSON(rpeChart, 30, extraJson);

const noteData = (
    type: NoteType,
    start: TimeT,
    end: TimeT,
    positionX = 0,
) =>
    ({
        type,
        startTime: start,
        endTime: end,
        positionX,
        above: 0,
        alpha: 1,
        isFake: 0,
        size: 1,
        judgeSize: 1,
        speed: 1,
        yOffset: 0,
        visibleBeats: 999,
    }) as never;

const setup = () => {
    const chart = makeChart();
    const ops = new Op.OperationList(chart);
    const line = new JudgeLine(chart);

    ops.do(new Op.JudgeLineCreateOperation(chart, line));

    const hold = Note.fromKPAJSON(
        noteData(NoteType.hold, [2, 0, 1], [4, 0, 1], 0.25),
        chart,
        "",
    );
    const tap = Note.fromKPAJSON(
        noteData(NoteType.tap, [5, 0, 1], [5, 0, 1], 0.5),
        chart,
        "",
    );

    ops.do(new Op.NoteAddOperation(hold, line.getNode(hold, true)));
    ops.do(new Op.NoteAddOperation(tap, line.getNode(tap, true)));

    return { chart, ops, line, hold, tap };
};

let NotesEditorClass: typeof NotesEditor;

beforeAll(async () => {
    const window = new Window();
    const globals = globalThis as unknown as Record<string, unknown>;

    globals.window = window;
    globals.document = window.document;
    globals.Node = window.Node;
    globals.CustomEvent = window.CustomEvent;
    globals.HTMLElement = window.HTMLElement;
    globals.ResizeObserver = class {
        observe() {}
        disconnect() {}
    };

    ({ NotesEditor: NotesEditorClass } = await import("./notesEditor"));
});

interface FakeEditor {
    selectedNote: Note | null;
    selectingTail: boolean;
    dragGroupStart: Map<Note, { positionX: number; startTime: TimeT }> | null;
    dragGhost: Map<Note, unknown> | null;
    bodyGrip: { x: number; y: number } | null;
    wholeHold: Note | null;
    pointedPositionX: number;
    operationList: Op.OperationList;
    targetNNList: null;
    timeDivisor: number;
    positionGridSpan: number;
    timeGridSpan: number;
    lastBeats: number;
    magnifier: { zooming: boolean; zoom: number };
    gridSubdivision(): number;
    planMove(notes: readonly Note[], dx: number, ticks: number): unknown[];
    updateDragGhost(timeT: TimeT, bodyDrag?: boolean, pointer?: { x: number; beats: number }): void;
    commitDrag(): void;
    submittedTimeMoves: unknown[];
}

const makeEditor = (line: JudgeLine, ops: Op.OperationList): FakeEditor => {
    const editor = Object.create(NotesEditorClass.prototype) as FakeEditor & {
        _target: JudgeLine;
        submitMoves(operations: unknown[], timeMoves: unknown[]): void;
    };

    editor._target = line;
    editor.targetNNList = null;
    editor.operationList = ops;
    editor.timeDivisor = 4;
    editor.positionGridSpan = 135;
    editor.timeGridSpan = 1;
    editor.lastBeats = 0;
    editor.selectedNote = null;
    editor.selectingTail = false;
    editor.dragGroupStart = null;
    editor.dragGhost = null;
    editor.bodyGrip = null;
    editor.wholeHold = null;
    editor.pointedPositionX = 0;
    editor.magnifier = { zooming: false, zoom: 1 };

    const originalSubmitMoves = NotesEditorClass.prototype["submitMoves"];
    editor.submitMoves = function (operations, timeMoves) {
        this.submittedTimeMoves = timeMoves;
        originalSubmitMoves.call(this, operations, timeMoves);
    };

    return editor;
};

const beats = (time: TimeT) => TC.toBeats(time);

describe("NotesEditor Hold 命中", () => {
    it("点击 Hold 头命中的是头目标（不是中段）", () => {
        const { line, ops, hold } = setup();
        const editor = makeEditor(line, ops) as FakeEditor & {
            selectionManager: SelectionManager<Note | { note: Note }>;
            drawNote: (beats: number, note: Note, nth: number, showsFrom: boolean) => void;
            matrix: { a: number; b: number; c: number; d: number; e: number; f: number };
            matrixBeats: number;
            timeRatio: number;
            noteWidth: number;
            noteHeight: number;
            clippingRect: [number, number, number, number];
            notesSelection: Set<Note>;
            context: CanvasRenderingContext2D;
            respack: { getNoteFromType: (type: NoteType) => unknown; HOLD_BODY: unknown };
        };

        editor.selectionManager = new SelectionManager();
        editor.selectionManager.refresh();
        editor.notesSelection = new Set();
        editor.matrixBeats = 0;
        editor.timeRatio = 100;
        editor.noteWidth = 54;
        editor.noteHeight = 10;
        editor.clippingRect = [0, 0, 600, 900];
        editor.matrix = { a: 1, b: 0, c: 0, d: -100, e: 0, f: 0 };
        editor.context = new Proxy(
            {},
            {
                get: (_target, key) =>
                    key === "measureText"
                        ? () => ({ width: 0 })
                        : () => undefined,
                set: () => true,
            },
        ) as unknown as CanvasRenderingContext2D;
        editor.respack = {
            getNoteFromType: () => ({}),
            HOLD_BODY: {},
        };

        editor.drawNote(0, hold, 0, false);

        const head = editor.selectionManager.click(
            hold.positionX,
            -TC.toBeats(hold.startTime) * editor.timeRatio,
        );
        expect(head).toBeTruthy();
        expect(head!.target).toBe(hold);
        expect("left" in head!).toBe(false);

        const tail = editor.selectionManager.click(
            hold.positionX,
            -TC.toBeats(hold.endTime) * editor.timeRatio,
        );
        expect(tail).toBeTruthy();
        expect(tail!.target).not.toBe(hold);
    });
});

describe("NotesEditor 拖动 ghost / 提交", () => {
    it("单拖 Hold 头：只改 startTime，尾不动，ghost 长度随头变化", () => {
        const { ops, line, hold } = setup();
        const editor = makeEditor(line, ops);

        editor.selectedNote = hold;
        editor.selectingTail = false;
        editor.pointedPositionX = 0.25;
        editor.updateDragGhost([3, 0, 1], false, { x: 0, beats: 3 });

        const ghost = editor.dragGhost!.get(hold) as {
            time: TimeT;
            endTime?: TimeT;
        };
        expect(beats(ghost.time)).toBe(3);
        expect(beats(ghost.endTime!)).toBe(4);

        editor.commitDrag();

        expect(beats(hold.startTime)).toBe(3);
        expect(beats(hold.endTime)).toBe(4);
    });

    it("Hold ghost 非法（start >= end）时保留上一份合法 dragGhost", () => {
        const { ops, line, hold } = setup();
        const editor = makeEditor(line, ops);

        editor.selectedNote = hold;
        editor.selectingTail = false;
        editor.pointedPositionX = hold.positionX;

        editor.updateDragGhost([3, 0, 1], false, { x: 0, beats: 3 });
        const validGhost = editor.dragGhost;
        expect(beats((validGhost!.get(hold) as { time: TimeT }).time)).toBe(3);

        // 拖头越过尾：start(5) >= end(4)，新 ghost 不生效，继续用旧的
        editor.updateDragGhost([5, 0, 1], false, { x: 0, beats: 5 });
        expect(editor.dragGhost).toBe(validGhost);
        const ghost = editor.dragGhost!.get(hold) as {
            time: TimeT;
            endTime?: TimeT;
        };
        expect(beats(ghost.time)).toBe(3);
        expect(beats(ghost.endTime!)).toBe(4);

        editor.commitDrag();
        expect(beats(hold.startTime)).toBe(3);
        expect(beats(hold.endTime)).toBe(4);
    });

    it("多选拖动中出现非法 Hold ghost 时，整份新 ghost 丢弃", () => {
        const { ops, line, hold, tap } = setup();
        const editor = makeEditor(line, ops);

        editor.selectedNote = hold;
        editor.selectingTail = false;
        editor.dragGroupStart = new Map([
            [hold, { positionX: hold.positionX, startTime: hold.startTime }],
            [tap, { positionX: tap.positionX, startTime: tap.startTime }],
        ]);
        editor.pointedPositionX = hold.positionX;

        editor.updateDragGhost([3, 0, 1], false, { x: 0, beats: 3 });
        const validGhost = editor.dragGhost;
        expect(
            beats((validGhost!.get(tap) as { time: TimeT }).time),
        ).toBe(6);

        // Hold 头越界，整份 ghost（含 tap）都保留旧值
        editor.updateDragGhost([5, 0, 1], false, { x: 0, beats: 5 });
        expect(editor.dragGhost).toBe(validGhost);
        expect(
            beats((editor.dragGhost!.get(tap) as { time: TimeT }).time),
        ).toBe(6);

        editor.commitDrag();
        expect(beats(hold.startTime)).toBe(3);
        expect(beats(hold.endTime)).toBe(4);
        expect(beats(tap.startTime)).toBe(6);
    });

    it("单拖 Hold 头横向移动：时间不变，positionX 改变", () => {
        const { ops, line, hold } = setup();
        const editor = makeEditor(line, ops);

        editor.selectedNote = hold;
        editor.selectingTail = false;
        editor.pointedPositionX = hold.positionX + 0.5;
        editor.updateDragGhost([2, 0, 1], false, { x: 1, beats: 2 });
        editor.commitDrag();

        expect(hold.positionX).toBe(0.75);
        expect(beats(hold.startTime)).toBe(2);
        expect(beats(hold.endTime)).toBe(4);
    });

    it("单拖 Hold 头向前移动整数拍：负整数偏移仍只改头", () => {
        const { ops, line, hold } = setup();
        const editor = makeEditor(line, ops);

        editor.selectedNote = hold;
        editor.selectingTail = false;
        editor.pointedPositionX = hold.positionX;
        editor.updateDragGhost([1, 0, 1], false, { x: 0, beats: 1 });

        const ghost = editor.dragGhost!.get(hold) as {
            time: TimeT;
            endTime?: TimeT;
        };
        expect(beats(ghost.time)).toBe(1);
        expect(beats(ghost.endTime!)).toBe(4);

        editor.commitDrag();
        expect(beats(hold.startTime)).toBe(1);
        expect(beats(hold.endTime)).toBe(4);
    });

    it("单拖 Hold 尾向前移动整数拍：负整数偏移仍只改尾", () => {
        const { ops, line, hold } = setup();
        const editor = makeEditor(line, ops);

        editor.selectedNote = hold;
        editor.selectingTail = true;
        editor.pointedPositionX = hold.positionX;
        editor.updateDragGhost([3, 0, 1], false, { x: 0, beats: 3 });
        editor.commitDrag();

        expect(beats(hold.startTime)).toBe(2);
        expect(beats(hold.endTime)).toBe(3);
    });

    it("单拖 Hold 头同时改变 X 与时间：尾仍不动", () => {
        const { ops, line, hold } = setup();
        const editor = makeEditor(line, ops);

        editor.selectedNote = hold;
        editor.selectingTail = false;
        editor.pointedPositionX = hold.positionX + 0.5;
        editor.updateDragGhost([3, 0, 1], false, { x: 1, beats: 3 });
        editor.commitDrag();

        expect(hold.positionX).toBe(0.75);
        expect(beats(hold.startTime)).toBe(3);
        expect(beats(hold.endTime)).toBe(4);
    });

    it("单拖 Hold 尾：只改 endTime，头不动", () => {
        const { ops, line, hold } = setup();
        const editor = makeEditor(line, ops);

        editor.selectedNote = hold;
        editor.selectingTail = true;
        editor.pointedPositionX = 0.25;
        editor.updateDragGhost([6, 0, 1], false, { x: 0, beats: 6 });

        const ghost = editor.dragGhost!.get(hold) as {
            time: TimeT;
            endTime?: TimeT;
        };
        expect(beats(ghost.time)).toBe(2);
        expect(beats(ghost.endTime!)).toBe(6);

        editor.commitDrag();

        expect(beats(hold.startTime)).toBe(2);
        expect(beats(hold.endTime)).toBe(6);
    });

    it("批量拖动中拖动 Hold 头：整组只移动头，Hold 尾不动", () => {
        const { ops, line, hold, tap } = setup();
        const editor = makeEditor(line, ops);

        editor.selectedNote = hold;
        editor.selectingTail = false;
        editor.dragGroupStart = new Map([
            [hold, { positionX: hold.positionX, startTime: hold.startTime }],
            [tap, { positionX: tap.positionX, startTime: tap.startTime }],
        ]);
        editor.pointedPositionX = hold.positionX;
        editor.updateDragGhost([3, 0, 1], false, { x: 0, beats: 3 });
        editor.commitDrag();

        expect(beats(hold.startTime)).toBe(3);
        expect(beats(hold.endTime)).toBe(4);
        expect(beats(tap.startTime)).toBe(6);
    });

    it("批量拖动中拖动 Hold 尾：整组只移动尾，头与 X 不动", () => {
        const { ops, line, hold, tap } = setup();
        const editor = makeEditor(line, ops);

        editor.selectedNote = hold;
        editor.selectingTail = true;
        editor.dragGroupStart = new Map([
            [hold, { positionX: hold.positionX, startTime: hold.startTime }],
            [tap, { positionX: tap.positionX, startTime: tap.startTime }],
        ]);
        editor.pointedPositionX = hold.positionX + 0.5;
        editor.updateDragGhost([5, 0, 1], false, { x: 1, beats: 5 });
        editor.commitDrag();

        expect(beats(hold.startTime)).toBe(2);
        expect(beats(hold.endTime)).toBe(5);
        expect(hold.positionX).toBe(0.25);
        expect(beats(tap.startTime)).toBe(6);
        expect(tap.positionX).toBe(0.5);
    });

    it("批量拖尾越界时保留上一份合法 ghost", () => {
        const { ops, line, hold, tap } = setup();
        const editor = makeEditor(line, ops);

        editor.selectedNote = hold;
        editor.selectingTail = true;
        editor.dragGroupStart = new Map([
            [hold, { positionX: hold.positionX, startTime: hold.startTime }],
            [tap, { positionX: tap.positionX, startTime: tap.startTime }],
        ]);
        editor.pointedPositionX = hold.positionX;

        editor.updateDragGhost([5, 0, 1], false, { x: 0, beats: 5 });
        const validGhost = editor.dragGhost;
        expect(beats((validGhost!.get(hold) as { endTime: TimeT }).endTime)).toBe(5);

        // 往回拖过 Hold 头：end(1) <= start(2)，整份新 ghost 丢弃
        editor.updateDragGhost([1, 0, 1], false, { x: 0, beats: 1 });
        expect(editor.dragGhost).toBe(validGhost);
        expect(beats((editor.dragGhost!.get(hold) as { endTime: TimeT }).endTime)).toBe(5);
        expect(beats((editor.dragGhost!.get(tap) as { time: TimeT }).time)).toBe(6);

        editor.commitDrag();
        expect(beats(hold.startTime)).toBe(2);
        expect(beats(hold.endTime)).toBe(5);
        expect(beats(tap.startTime)).toBe(6);
    });
});
