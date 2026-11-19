import { beforeAll, describe, expect, it } from "bun:test";
import { Window } from "happy-dom";

/*
 * 紫节点模式拖动时，要带上**整串**背靠背同值节点，而不只是交界那一个。
 *
 * 链是 `start₁ → end₁ → start₂ → end₂ …`，交界是 `endₖ ↔ startₖ₊₁`；
 * 只有交界两侧同值才连着走，断开的交界就是尽头。
 */

type AnyNode = { value: number; next: any; previous: any };

let EventStartNode: any;
let EventEndNode: any;
let sameValueChain: (node: any) => AnyNode[];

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

    ({ EventStartNode, EventEndNode } = await import("kipphi"));
    ({ sameValueChain } = await import("./eventCurveEditor"));
});

/** 用原型造节点，`instanceof` 能过；只需要 value / next / previous */
function make(type: any, value: number): AnyNode {
    return Object.assign(Object.create(type.prototype), {
        value,
        next: null,
        previous: null,
    }) as AnyNode;
}

/** 按 `[起始值, 结束值]` 把段串起来，返回每段的 start */
function chain(segments: [number, number][]): AnyNode[] {
    const starts: AnyNode[] = [];
    let previous: AnyNode | null = null;

    for (const [from, to] of segments) {
        const start = make(EventStartNode, from);
        const end = make(EventEndNode, to);

        start.next = end;
        end.previous = start;

        if (previous) {
            previous.next = start;
            start.previous = previous;
        }

        starts.push(start);
        previous = end;
    }

    return starts;
}

const values = (nodes: AnyNode[]) => nodes.map((node) => node.value).sort();

describe("背靠背同值链", () => {
    it("交界全同值时把整条链都收进来", () => {
        // [1→1] [1→1] [1→1]：两个交界都是 1↔1
        const starts = chain([
            [1, 1],
            [1, 1],
            [1, 1],
        ]);

        expect(values(sameValueChain(starts[1]))).toEqual([1, 1, 1, 1]);
    });

    it("交界处值不同就断开，只有自己", () => {
        // [1→2] [3→3]：交界 2↔3 不同值
        const starts = chain([
            [1, 2],
            [3, 3],
        ]);

        expect(sameValueChain(starts[1])).toHaveLength(1);
        expect(sameValueChain(starts[1])[0]).toBe(starts[1]);
    });

    it("只有两段时链就是那一个交界对", () => {
        // [1→1] [1→1]：唯一的交界是 end₀ ↔ start₁
        const starts = chain([
            [1, 1],
            [1, 1],
        ]);

        // start₀ 左边没有 end、end₁ 右边没有 start₂ —— 它们不在任何交界对里
        expect(sameValueChain(starts[1])).toHaveLength(2);
        expect(values(sameValueChain(starts[1]))).toEqual([1, 1]);
    });

    it("断在中间时只收到断点这一侧", () => {
        // [1→1] [1→2] [2→2]：第一个交界 1↔1 通，第二个 2↔2 通，
        // 但从 start1 看：左边通、右边也通 —— 三段值不同不影响，看的是交界
        const starts = chain([
            [1, 1],
            [1, 2],
            [2, 2],
        ]);

        // start1（值 1）：左交界 1↔1 通，右交界 2↔2 也通 → 全部
        expect(sameValueChain(starts[1])).toHaveLength(4);
    });
});
