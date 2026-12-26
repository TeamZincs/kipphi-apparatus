import "./polyfillSet";
import {
    Coordinate,
    drawLine,
    identity,
    Images,
    Matrix33,
    rgb,
    type EffectShader,
} from "kipphi-player";
import {
    builtinShaderUniforms,
    shaderUniformsOf,
    type ShaderUniform,
    type ShaderUniformValue,
} from "./shaderUniforms";
import { KPAEvent, SelectState, type LTWH } from "./notesEditor";
import {
    BezierEasing,
    BPMEndNode,
    BPMStartNode,
    ColorEasedEvaluator,
    EasedEvaluator,
    Easing,
    EffectEndNode,
    EffectNodeSequence,
    EffectStartNode,
    EventEndNode,
    EventNode,
    EventNodeLike,
    EventNodeSequence,
    EventStartNode,
    EventType,
    EventValueType,
    ExpressionEvaluator,
    fixedEasing,
    JudgeLine,
    linearEasing,
    MacroEvaluator,
    NodeType,
    NormalEasing,
    numberToRatio,
    Op as O,
    TC,
    TemplateEasing,
    type BgVideo,
    type EventValueESType,
    type EventValueTypeOfType,
    type NonLastStartNode,
    type RGB,
    type SpeedENS,
    type TimeT,
} from "kipphi";
import { SelectionManager } from "./selectionManager";
import {
    describeBinding,
    DEFAULT_HOTKEYS,
    mainPasteKeys,
    resolveHotkey,
    type HotkeyAction,
    type HotkeyOverrides,
} from "./keybindings";
import {
    drawBezierCurve,
    getCanvasCoordFromEvent,
    getPercentile,
    on,
    type StripReadonly,
} from "./util";
import { messages } from "./messages";
import { rgb2hex } from "kipphi";

class KPANodeSelectedEvent extends KPAEvent {
    constructor(
        public node:
            EventStartNode<EventValueESType> | EventEndNode<EventValueESType>,
    ) {
        super("nodeselected");
    }
}
class KPANodeScopeselectedEvent extends KPAEvent {
    constructor(public nodes: Set<EventStartNode<EventValueESType>>) {
        super("nodescopeselected");
    }
}

class KPABPMAffectedEvent extends KPAEvent {
    constructor() {
        super("bpmaffected");
    }
}

class KPALayerChangeEvent extends KPAEvent {
    constructor(public readonly layer: LayerID) {
        super("layerchange");
    }
}

class KPAEventTypeChangeEvent extends KPAEvent {
    constructor(public readonly eventType: EventTypeName | "general") {
        super("eventtypechange");
    }
}

interface KPANodeEventMap {
    nodeselected: KPANodeSelectedEvent;
    nodescopeselected: KPANodeScopeselectedEvent;
    layerchange: KPALayerChangeEvent;
    eventtypechange: KPAEventTypeChangeEvent;
    /** 竖向拖 / 滚轮推播放位置，页面据此 seek（原生 `Event` + 附加字段） */
    timescroll: Event & { deltaBeats: number };
    /** 画布里的换线按钮：页面同步 `selectedLineNumber` */
    targetchange: Event & { judgeLine?: { id: number } };
}

const COLOR_INTERPOLATION_STEP = 0.05;
const COLOR_INTERPOLATION_MAX_STOPS = 20;

const eventTypeMap = [
    {
        // moveX
        valueGridSpan: 135,
        valueRange: [-675, 675],
    },
    {
        // moveY
        valueGridSpan: 180,
        valueRange: [-450, 450],
    },
    {
        // rotate
        valueGridSpan: 90,
        valueRange: [-360, 360],
    },
    {
        // alpha
        valueGridSpan: 17,
        valueRange: [0, 255],
    },
    {
        // speed
        valueGridSpan: 2,
        valueRange: [-5, 15],
    },
    {
        // easing
        valueGridSpan: 270,
        valueRange: [-675, 675],
    },
    {
        // bpm
        valueGridSpan: 40,
        valueRange: [0, 400],
    },
    {
        // scaleX
        valueGridSpan: 1,
        valueRange: [-5, 5],
    },
    {
        // scaleY
        valueGridSpan: 1,
        valueRange: [-5, 5],
    },
    null, // text
    null, // color
    null, // video
    {
        // videoAlpha
        valueGridSpan: 0.05,
        valueRange: [0, 1],
    },
    {
        // videoDim
        valueGridSpan: 0.05,
        valueRange: [0, 1],
    },
] satisfies { valueGridSpan: number; valueRange: [number, number] }[];

type EventTypeName =
    | "moveX"
    | "moveY"
    | "alpha"
    | "rotate"
    | "speed"
    | "easing"
    | "bpm"
    | "scaleX"
    | "scaleY"
    | "text"
    | "color";
type ExtendedEventTypeName = "scaleX" | "scaleY" | "text" | "color";

export enum NewNodeState {
    controlsStart,
    controlsEnd,
    controlsBoth,
}

const eventTypeKeys = [
    "moveX",
    "moveY",
    "alpha",
    "rotate",
    "speed",
    "easing",
    "bpm",
    "scaleX",
    "scaleY",
    "text",
    "color",
    "videoAlpha",
    "videoDim",
] as const;
const normalTypes = [
    "moveX",
    "moveY",
    "alpha",
    "rotate",
    "speed",
    "easing",
    "bpm",
] as const;
const extendedTypes = ["scaleX", "scaleY", "text", "color"] as const;
const numericEventTypeKeys = [
    "moveX",
    "moveY",
    "alpha",
    "rotate",
    "speed",
    "easing",
    "bpm",
    "scaleX",
    "scaleY",
    "videoAlpha",
    "videoDim",
] as const;

type ChangeTargetOptions = { judgeLine?: JudgeLine; layerID?: LayerID };

const ALL = 255;

/**
 * 总览里能选的"层"。
 *
 * `eff` 是特效段，`ezn` 是**所有模板缓动**（`chart.templateEasingLib`）——
 * 它不对应任何一条判定线，纯粹用来横向比较几条模板曲线。
 *
 * `vdo` 是背景视频（`chart.videos`）：同样不挂在判定线上，右侧一列是每个视频的
 * id 按钮，中间画当前选中那条的 `alpha` / `dim`（两者都是**视频局部时间**）。
 */
type LayerID = "0" | "1" | "2" | "3" | "ex" | "glb" | "eff" | "ezn" | "vdo";

/**
 * @example
 * 
 * 
    eventSequenceEditors = new EventSequenceEditors(
        eventSequenceEditorCanvas,
        [0, 0, 600, 900],
        operationList
    );
    eventSequenceEditors.changeTarget({ judgeLine: chart.judgeLines[0] });
    // 注意这句，不然容易出错
 */
/** 事件节点颜色：开始蓝、结束红、同值联动组紫 */
const NODE_START_COLOR = "#4c8dff";
const NODE_END_COLOR = "#f2545b";
const NODE_LINKED_COLOR = "#a855f7";

/**
 * 圆角多边形路径：在每个顶点用 `arcTo` 切圆角。
 *
 * `points` 按顺序给出多边形顶点；从第一条边的中点起笔，依次在顶点处倒角。
 */
function roundedPolygonPath(
    context: CanvasRenderingContext2D,
    points: ReadonlyArray<{ x: number; y: number }>,
    radius: number,
): void {
    const count = points.length;

    if (count < 3) return;

    const r = Math.max(0, radius);
    const first = points[0]!;
    const second = points[1]!;

    context.beginPath();
    context.moveTo((first.x + second.x) / 2, (first.y + second.y) / 2);

    for (let index = 1; index <= count; index += 1) {
        const current = points[index % count]!;
        const next = points[(index + 1) % count]!;

        context.arcTo(current.x, current.y, next.x, next.y, r);
    }

    context.closePath();
}

export class EventSequenceEditors extends EventTarget {
    selectState: SelectState;
    timeDivisor: number = 4;

    /** 拖到边缘 1/6 时自动滚动视野（和音符画布同一个开关） */
    edgeScrollEnabled = true;

    private edgeScroll = 0;
    /** 横向分量（`scrollViewX` 的 fraction/秒） */
    private edgeScrollX = 0;
    private edgeScrollStrength = 0;
    private edgeScrollRaf = 0;
    private edgeScrollLast = 0;

    /**
     * 指针停在上 / 下边缘 1/6 内就持续滚视野（时间方向）。
     *
     * 和音符侧同一套规则：越靠边越快，上限每秒半个视野。
     */
    updateEdgeScroll(event: PointerEvent): void {
        const editor = this.activatedEditor as unknown as {
            state?: number;
        } | null;

        /*
         * 指针位置和可见区都用**外层**的：`pointerInBitmap` / `clippingRect`
         * 只挂在 `EventSequenceEditors` 上，子编辑器没有这两个成员
         *（之前误用 `editor.pointerInBitmap`，永远 undefined → 一直早退）。
         */
        if (
            !this.edgeScrollEnabled ||
            !editor ||
            (editor.state !== EventCurveEditorState.selecting &&
                editor.state !== EventCurveEditorState.selectingScope)
        ) {
            this.stopEdgeScroll();

            return;
        }

        const point = this.pointerInBitmap(event);
        const [, top, , height] = this.clippingRect;
        const localY = point.y - top;
        const zone = height / 6;

        if (!Number.isFinite(localY) || zone <= 0) {
            this.stopEdgeScroll();

            return;
        }

        let direction = 0;
        let strength = 0;

        if (localY < zone) {
            // 贴近顶部（拍数更大的方向）
            direction = 1;
            strength = 1 - Math.max(0, localY) / zone;
        } else if (localY > height - zone) {
            direction = -1;
            strength = 1 - (height - localY) / zone;
        }

        /*
         * 横向：`matrix` 里 `x = (value - median) * ratio`，值大在右。
         * 拖到**左**边缘要看到更小的值 → `median` 减小 → `dx` 取负。
         */
        let dx = 0;

        const [left, , width] = this.clippingRect;
        const localX = point.x - left;
        const zoneX = width / 6;

        if (Number.isFinite(localX) && zoneX > 0) {
            if (localX < zoneX) {
                dx = -(1 - Math.max(0, localX) / zoneX);
            } else if (localX > width - zoneX) {
                dx = 1 - (width - localX) / zoneX;
            }

        }

        this.edgeScroll = direction;
        this.edgeScrollX = Math.max(-1, Math.min(1, dx));
        this.edgeScrollStrength = Math.max(0, Math.min(1, strength));

        if (direction === 0 && this.edgeScrollX === 0) {
            this.stopEdgeScroll();
        } else {
            this.startEdgeScroll();
        }
    }

    private startEdgeScroll(): void {
        if (this.edgeScrollRaf) return;
        if (typeof requestAnimationFrame !== "function") return;

        this.edgeScrollLast = 0;
        this.edgeScrollRaf = requestAnimationFrame((now) =>
            this.tickEdgeScroll(now),
        );
    }

    private tickEdgeScroll(now: number): void {
        const editor = this.activatedEditor as unknown as {
            canvasPoint?: Coordinate | null;
            applyDragAt?: (coord: Coordinate) => void;
        };

        if ((!this.edgeScroll && !this.edgeScrollX) || !editor?.canvasPoint) {
            this.edgeScrollRaf = 0;

            return;
        }

        const dt = Math.min(64, now - (this.edgeScrollLast || now));

        this.edgeScrollLast = now;

        // 可见拍数范围在子编辑器上（外层没有 timeSpan）
        const span =
            (editor as unknown as { timeSpan?: number }).timeSpan ?? 4;
        /*
         * 上限：每秒滚一屏，**乘上方向**。
         *
         * 之前漏了 `this.edgeScroll`，`dy` 恒为正 —— 拖到上边和下边都往前翻。
         */
        const dy =
            this.edgeScroll *
            this.edgeScrollStrength *
            span *
            (dt / 1000);

        /*
         * 视口平移要**两层都改**：
         *   · 子编辑器搬 `zoomAnchor`（网格范围和矩阵都以它为准）；
         *   · 外层 `lastBeats` 是下一帧 `draw()` 的入参，不改会被推回旧值。
         */
        /*
         * **直接推播放位置**（`scrollTimeBy` 派发 `timescroll`，页面去 seek）。
         *
         * 只改本地 `lastBeats` 不行：页面在 `player.drawn` 里会用
         * `renderingBeats` 调 `draw(beats)`，本地值每帧被拽回去 ——
         * 就是"滚出去一点又被拉回来"。
         *
         * `scrollTimeBy` 内部会先 `draw` 一次（重建吸附表），所以下面的
         * `applyDragAt` 拿到的是新表。
         */
        if (dy !== 0) this.scrollTimeBy(dy);

        /*
         * 横向：平移值域（`autoRangeEnabled` 开着时子编辑器会忽略）。
         *
         * **不要再乘 `edgeScrollStrength`** —— 那个强度是按**纵向**距离算的，
         * 鼠标停在左右边缘时它是 0，乘上去 `fraction` 恒为 0（横向完全不动）。
         * `edgeScrollX` 自己已经带了 0~1 的强度和方向。
         */
        if (this.edgeScrollX !== 0) {
            (editor as unknown as { scrollViewX?: (f: number) => void })
                .scrollViewX?.(this.edgeScrollX * (dt / 1000));
        }

        editor.applyDragAt?.(editor.canvasPoint);
        this.draw(this.lastBeats);

        this.edgeScrollRaf = requestAnimationFrame((next) =>
            this.tickEdgeScroll(next),
        );
    }

    stopEdgeScroll(): void {
        this.edgeScroll = 0;
        this.edgeScrollX = 0;
        this.edgeScrollStrength = 0;

        if (this.edgeScrollRaf && typeof cancelAnimationFrame === "function") {
            cancelAnimationFrame(this.edgeScrollRaf);
        }

        this.edgeScrollRaf = 0;
    }



    /**
     * 设置所有数值子编辑器的值网格步长（`undefined` = 各事件类型的默认值）。
     *
     * 只有 `NumericEventCurveEditor` 有 `valueGridInterval`；文本 / 颜色 /
     * 总览没有值维度，跳过。
     */
    setValueGridInterval(interval: number | undefined): void {
        for (const editor of this.numericSubEditors()) {
            editor.valueGridInterval = interval;
        }

        this.draw(this.lastBeats);
    }

    /**
     * 设置所有子编辑器的时间跨度（可见拍数）。
     *
     * 音符侧和事件侧原来各管各的，设置页只改音符 —— 事件画布的时间轴一直是
     * 默认跨度，和音符对不上。
     */
    setTimeSpan(span: number): void {
        const editors = [
            ...this.numericSubEditors(),
            this.text,
            this.color,
            this.video,
            this.effectShader,
            this.general,
        ];

        for (const editor of editors) {
            editor.timeSpan = span;
        }

        this.draw(this.lastBeats);
    }

    /** 设置所有子编辑器的画布底色（页面按主题切换时调） */
    setBackgroundColor(color: string): void {
        const editors: { backgroundColor: string }[] = [
            ...this.numericSubEditors(),
            this.text,
            this.color,
            this.video,
            this.effectShader,
            this.general,
        ];

        for (const editor of editors) {
            editor.backgroundColor = color;
        }

        this.draw(this.lastBeats);
    }

    private numericSubEditors(): NumericEventCurveEditor[] {
        return [
            this.moveX,
            this.moveY,
            this.alpha,
            this.rotate,
            this.speed,
            this.easing,
            this.scaleX,
            this.scaleY,
            this.videoAlpha,
            this.videoDim,
            this.bpm,
        ];
    }

    readonly moveX: NumericEventCurveEditor;
    readonly moveY: NumericEventCurveEditor;
    readonly alpha: NumericEventCurveEditor;
    readonly rotate: NumericEventCurveEditor;
    readonly speed: NumericEventCurveEditor;
    readonly easing: NumericEventCurveEditor;

    readonly text: TextEventSequenceEditor;
    readonly color: ColorEventSequenceEditor;

    readonly scaleX: NumericEventCurveEditor;
    readonly scaleY: NumericEventCurveEditor;

    readonly video: TextEventSequenceEditor;
    readonly videoAlpha: NumericEventCurveEditor;
    readonly videoDim: NumericEventCurveEditor;
    readonly bpm: NumericEventCurveEditor;

    readonly general: GeneralEventSequencesEditor;

    /** `eff` 层点进来的临时目标：着色器名序列 */
    readonly effectShader: TextEventSequenceEditor;
    /** `eff` 层点进来的临时目标：某个 uniform 变量序列 */
    readonly effectVar: NumericEventCurveEditor;

    lastBeats: number;
    easingBeats: number = 0;

    useEasing: Easing = linearEasing;

    /** 编辑器的逻辑宽高：按钮和字体都使用这个坐标系 */
    private get logicalWidth(): number {
        return this.clippingRect[2];
    }

    private get logicalHeight(): number {
        return this.clippingRect[3];
    }

    private get pixelRatio(): number {
        return this.logicalWidth > 0 ? this.canvas.width / this.logicalWidth : 1;
    }

    private setScreenTransform(context: CanvasRenderingContext2D): void {
        const ratio = this.pixelRatio;

        context.setTransform(ratio, 0, 0, ratio, 0, 0);
    }

    constructor(
        public canvas: HTMLCanvasElement,
        public clippingRect: LTWH,
        public readonly operationList: O.OperationList,
        timeBasis: number,
    ) {
        super();
        this.init(timeBasis || 0);
    }
    init(timeBasis = 0) {
        for (const type of numericEventTypeKeys) {
            (this as StripReadonly<this>)[type] = new NumericEventCurveEditor(
                EventType[type],
                this.canvas,
                this.clippingRect,
                this.operationList,
                this,
            );
            this[type].active = false;
            this[type].timeBasis = timeBasis;
        }
        (this as StripReadonly<this>).text = new TextEventSequenceEditor(
            EventType.text,
            this.canvas,
            this.clippingRect,
            this.operationList,
            this,
        );
        (this as StripReadonly<this>).color = new ColorEventSequenceEditor(
            EventType.color,
            this.canvas,
            this.clippingRect,
            this.operationList,
            this,
        );
        (this as StripReadonly<this>).video = new TextEventSequenceEditor(
            EventType.video,
            this.canvas,
            this.clippingRect,
            this.operationList,
            this,
        );
        this.text.timeBasis = timeBasis;
        this.color.timeBasis = timeBasis;
        this.bpm.target = this.operationList.chart.timeCalculator.bpmSequence; // 这个不会变

        /*
         * `video` / `videoAlpha` / `videoDim` 不再绑死了。
         *
         * kipphi 3.0 把谱面级的 `chart.video`（阶梯序列：一个视频持续到下一个开始）
         * 换成了 `chart.videos: BgVideo[]` —— 每个视频从自己的 `time` 开始播到媒体
         * 自身时长结束，`alpha` / `dim` 是**视频局部时间**的序列。
         *
         * 所以这三条只能在 `vdo` 层点某条视频时才临时绑上去（`changeVideoActively`），
         * 和 `eff` 层点 uniform 一个路子。这里只保留公共的 `timeBasis`。
         */
        this.video.timeBasis = timeBasis;
        this.videoAlpha.timeBasis = timeBasis;
        this.videoDim.timeBasis = timeBasis;

        (this as StripReadonly<this>).general = new GeneralEventSequencesEditor(
            this.canvas,
            this.clippingRect,
            this.operationList,
            this,
        );
        this.general.timeBasis = timeBasis;

        // eff 层的两个临时编辑器：点哪条就把它绑到哪条序列上。
        // type 只是给取值轴定个默认标度，不做 createTarget（target 一定由外面给上）
        (this as StripReadonly<this>).effectShader =
            new TextEventSequenceEditor(
                EventType.text,
                this.canvas,
                this.clippingRect,
                this.operationList,
                this,
            );
        (this as StripReadonly<this>).effectVar = new NumericEventCurveEditor(
            EventType.speed,
            this.canvas,
            this.clippingRect,
            this.operationList,
            this,
        );
        this.effectShader.active = false;
        this.effectVar.active = false;
        this.effectShader.timeBasis = timeBasis;
        this.effectVar.timeBasis = timeBasis;

        on(["pointermove"], this.canvas, (event) => {
            if (
                this.activePointerId !== null &&
                event.pointerId !== this.activePointerId
            ) {
                return;
            }

            // 触摸没有悬停：没有主指针在按时的 touch pointermove 直接忽略
            if (
                this.activePointerId === null &&
                event.pointerType === "touch"
            ) {
                return;
            }

            const editor = this.activatedEditor;

            // 正在轴向拖动：只平移，不转发给编辑器的 moveHandler
            if (this.pan) {
                this.panBy(event);
                this.draw();

                return;
            }

            editor.moveHandler(event);
            // 框选 / 拖动都允许指针到边缘时自动滚动（数值子编辑器内部也会调，重复无害）
            this.updateEdgeScroll(event);

            /*
             * 拖节点/音符时检测有没有滑进垃圾桶。
             *
             * 不依赖 ButtonManager 的 press —— 那是给"按下就在按钮上"用的；
             * 这里是从画布上按下、拖到按钮上，所以直接用 hit 判位置。
             */
            if (this.modesVisible && this.nodeDragActive()) {
                const point = this.pointerInBitmap(event);

                this.dragOverTrash = !!this.trashButtons.hit(point.x, point.y);
            }

            /*
             * 指针第一次进画布才起预览：
             *   · 从「笔」按钮拖出来 → 放一个节点
             *   · 从「粘贴」按钮拖出来 → 整串节点跟着指针
             */
            if ((this.dragPlaceMode || this.pendingPaste) && !editor.previewPoint) {
                if (this.pendingPaste) {
                    (editor as unknown as { pastePreviewMode: boolean }).pastePreviewMode = true;
                }

                editor.beginPreview();
            } else {
                editor.movePreview();
            }

            this.draw();
        });
        on(["pointerdown"], this.canvas, (event) => {
            if (this.activePointerId !== null) {
                // 小窗显示时允许第二根手指按倍数按钮，不打断主指针的拖动
                if (this.zoomPointerId === null && this.activatedEditor.magnifier.active) {
                    const point = this.pointerInBitmap(event);

                    if (this.zoomButtons.press(point.x, point.y) !== null) {
                        this.zoomPointerId = event.pointerId;
                        try {
                            this.canvas.setPointerCapture(event.pointerId);
                        } catch {
                            // 不支持 pointer capture 的环境退化为普通事件
                        }
                        this.draw();
                    }
                }

                return;
            }

            this.activePointerId = event.pointerId;
            try {
                this.canvas.setPointerCapture(event.pointerId);
            } catch {
                // 不支持 pointer capture 的环境退化为普通事件
            }

            // 按钮优先：命中就吃掉这次事件，不走编辑器的选中逻辑
            const point = this.pointerInBitmap(event);

            if (
                (this.modesVisible && this.modeButtons.press(point.x, point.y)) ||
                this.navButtons.press(point.x, point.y) ||
                // 总览里框选按钮不画，也不能被点中
                (this.modesVisible && this.scopeButtons.press(point.x, point.y)) ||
                this.zoomButtons.press(point.x, point.y) ||
                (this.nodeSelectionSize() > 0 &&
                    (this.multiButtons.press(point.x, point.y) ||
                        this.trashButtons.press(point.x, point.y)))
            ) {
                // 记住这次按下属于按钮：松手时**不能**再交给编辑器，
                // 否则它的 upHandler 会把刚切好的模式又改回去（表现为"切了没用"）
                this.buttonPressed = true;
                this.draw();

                return;
            }

            // 待粘贴：这一下只用来定位，松手才真的粘（和"放节点"同一套手感）
            if (this.pendingPaste) {
                const pasteEditor = this.activatedEditor as unknown as {
                    pastePreviewMode: boolean;
                };

                // 预览要画整串节点，而不是一个
                pasteEditor.pastePreviewMode = true;

                // 先把指针位置交给编辑器（它会更新 pointedTime / pointedValue）
                this.activatedEditor.moveHandler(event);
                this.activatedEditor.beginPreview();
                this.pasting = true;
                this.draw();

                return;
            }

            this.buttonPressed = false;
            this.activatedEditor.downHandler(event);

            // 点空白处（选完之后仍是 select）= 开始轴向拖动
            if (this.activatedEditor.state === EventCurveEditorState.select) {
                const anyEditor = this.activatedEditor as unknown as {
                    valueRange?: [number, number];
                    autoRangeEnabled?: boolean;
                    xPanning?: boolean;
                };

                this.pan = {
                    startX: point.x,
                    startY: point.y,
                    x: point.x,
                    y: point.y,
                    range: anyEditor.valueRange
                        ? [...anyEditor.valueRange]
                        : [0, 0],
                };

                /*
                 * 可能横向拖动时关掉 autoRange —— 否则每帧的 `adjust()` 都会
                 * 按"当前帧内的节点值"重算 `valueRange`，把平移结果拽回去
                 *（表现：视野不是平移，而是一侧边界钉死、另一侧不断延伸）。
                 *
                 * 条件不能是 `panAxis === "x"`：默认的 `"free"` 也会横向拖，
                 * 漏掉它就一直拖不动。
                 *
                 * **松手不恢复** —— AUTO 是用户可调的状态，关掉后由他自己再点开。
                 */
                if (this.panAxis !== "time" && anyEditor.autoRangeEnabled) {
                    anyEditor.autoRangeEnabled = false;
                    anyEditor.xPanning = true;
                }
            }

            this.draw();
        });
        /*
         * 指针离开画布：**轴向拖动要中断**。
         *
         * 捕获期间 pointerleave 会延迟到松手之后，真正的中断由 pointercancel 负责。
         */
        on(["pointerleave"], this.canvas, () => {
            if (this.activePointerId !== null) return;

            if (this.pan) {
                this.pan = null;
                this.draw(this.lastBeats);
            }

            this.stopEdgeScroll();
        });
        on(["pointercancel"], this.canvas, (event) => {
            if (this.zoomPointerId !== null && event.pointerId === this.zoomPointerId) {
                this.zoomButtons.release(-1, -1);
                this.zoomPointerId = null;

                return;
            }

            if (
                this.activePointerId !== null &&
                event.pointerId !== this.activePointerId
            ) {
                return;
            }

            this.activePointerId = null;
            if (this.zoomPointerId !== null) {
                // 保留 id，等副指针自己的 pointerup 来收尾，别让它落到画布逻辑里
                this.zoomButtons.release(-1, -1);
            }
            this.buttonPressed = false;
            this.dragOverTrash = false;

            if (this.pan) {
                const anyEditor = this.activatedEditor as unknown as {
                    xPanning?: boolean;
                };

                anyEditor.xPanning = false;
            }

            this.pan = null;
            this.stopEdgeScroll();
            this.draw(this.lastBeats);
        });
        on(["pointerup"], this.canvas, (event) => {
            if (this.zoomPointerId !== null && event.pointerId === this.zoomPointerId) {
                const point = this.pointerInBitmap(event);

                this.zoomPointerId = null;
                this.zoomButtons.release(point.x, point.y);
                this.draw(this.lastBeats);

                return;
            }

            if (
                this.activePointerId !== null &&
                event.pointerId !== this.activePointerId
            ) {
                return;
            }

            this.activePointerId = null;
            if (this.zoomPointerId !== null) {
                // 保留 id，等副指针自己的 pointerup 来收尾，别让它落到画布逻辑里
                this.zoomButtons.release(-1, -1);
            }

            // onClick 是在 release 里触发的，必须先交给按钮
            const point = this.pointerInBitmap(event);

            this.modeButtons.release(point.x, point.y);
            this.navButtons.release(point.x, point.y);
            this.scopeButtons.release(point.x, point.y);
            this.zoomButtons.release(point.x, point.y);
            this.multiButtons.release(point.x, point.y);
            this.trashButtons.release(point.x, point.y);

            if (this.buttonPressed) {
                this.buttonPressed = false;
                this.draw();

                return;
            }

            /*
             * 轴向拖动结束：只清 `xPanning`，**不恢复** `autoRangeEnabled`。
             *
             * 恢复的话，松手瞬间 `adjust()` 立刻按节点分布重算，视野又跳回
             * 原处，等于白拖。AUTO 交给用户自己点开。
             */
            if (this.pan) {
                const anyEditor = this.activatedEditor as unknown as {
                    xPanning?: boolean;
                };

                anyEditor.xPanning = false;
            }

            this.pan = null;

            // 粘贴定位的松手：在 pointer 处落子
            if (this.pasting) {
                this.pasting = false;
                this.pendingPaste = false;
                (this.activatedEditor as unknown as { pastePreviewMode: boolean })
                    .pastePreviewMode = false;
                this.activatedEditor.clearPreview();
                // `paste` 同样只在泛型子类上
                (
                    this.activatedEditor as unknown as {
                        paste: (deletesOriginal?: boolean, keepOriginalSeq?: boolean) => void;
                    }
                ).paste(false, false);
                this.draw();

                return;
            }

            // 画布上按下起的预览：松手就在这里落子
            if (this.activatedEditor.previewPoint) {
                // 单次 edit 模式会在 commitPreview 里恢复原模式
                this.activatedEditor.commitPreview();
                this.draw();

                return;
            }

            /*
             * 拖到垃圾桶上松手 → 交给子编辑器走"删除"分支。
             *
             * 只置标记、不在这里删：删完就 `return` 的话会跳过 `upHandler` 的
             * 状态收尾（`state` 停在 `selecting`），下一次 `mousemove` 又会
             * 重建 ghost —— 表现就是"删掉了但半透明副本还挂着"。
             */
            (this.activatedEditor as unknown as {
                dropToTrashOnRelease: boolean;
            }).dropToTrashOnRelease = this.dragOverTrash;

            this.dragOverTrash = false;
            this.activatedEditor.upHandler(event);

            // 松手：放大镜回到 1x（选中状态保留）
            this.activatedEditor.resetMagnifier();

            this.draw();
        });
        /**
         * 滚轮只转发给**当前激活**的编辑器。
         *
         * 三个子编辑器（总览 / 曲线 / 特效）共用同一张画布，如果各自在构造函数里挂
         * wheel，一次滚动会触发 3 次（`stopPropagation` 挡不住同元素上的其它监听器），
         * 于是时间跳三倍，还会让没激活的那个也去绘制、报「序列不存在」。
         */
        // 同理挂在父容器上：canvas 被浮层盖住时收不到 wheel
        (this.canvas.parentElement ?? this.canvas).addEventListener(
            "wheel",
            (event) => this.wheelHandler(event),
            { passive: false },
        );
        /*
        this.text = new TextEventSequenceEditor(this.parent.clientHeight - barHeight, this.parent.clientWidth, this);
        this.text.active = false;
        this.color = new ColorEventSequenceEditor(this.parent.clientHeight - barHeight, this.parent.clientWidth, this);
        this.color.active = false;
        */
        this.activatedEditor = this.general;
        this.general.active = true;
    }
    _selectedEditor: EventSequenceEditorBase;
    /**
     * 桌面端有个全局设置 `KPASettings.useRpeWheel`（滚轮方向反过来）。
     * 由页面把它透传到这里，编辑器自己不去读设置。
     */
    wheelReversed = false;

    /** 轴向锁定（时间 / 横轴），和音符编辑器同一套语义 */
    /**
     * 轴向锁定：
     *   · `"time"` —— 只滚时间；
     *   · `"x"`    —— 只滚横向（值的窗口）；
     *   · `"free"` —— 按手势方向自动判：与某一轴夹角 < 20° 就锁那一轴，
     *                否则两轴同时平移（默认）。
     */
    panAxis: "time" | "x" | "free" = "free";

    /**
     * 第一排：三个状态按钮。
     *
     * **靠右排**：左边是总览的层级按钮、曲线视图的"返回总览"，放左边会挡住。
     */
    readonly modeButtons = new ButtonManager("screen", {
        kind: "toolbar",
        size: 40,
        margin: 14,
        gap: 6,
        align: "right"
    });

    /** 第二排：判定线切换 + 轴向锁定 + 详细信息（同样靠右） */
    readonly navButtons = new ButtonManager("screen", {
        kind: "toolbar",
        size: 40,
        margin: 14,
        y: 14 + 40 + 6,
        gap: 6,
        align: "right"
    });

    /** 第三排：三种框选模式 */
    readonly scopeButtons = new ButtonManager("screen", {
        kind: "toolbar",
        size: 40,
        margin: 14,
        y: 14 + (40 + 6) * 2,
        gap: 6,
        align: "right"
    });

    /**
     * 「批量编辑」：**一格高、两格宽**，排在框选模式那一排的**左边**（这一排
     * 靠右对齐，所以往左让）。x 依赖画布宽度，每帧现算。
     *
     * 只在框选到节点时出现，点击派发 `multiedit`。
     */
    readonly multiButtons = new ButtonManager("screen", {
        kind: "row",
        x: 0,
        y: 14 + (40 + 6) * 2,
        cell: 86,
        height: 40
    });

    /**
     * 垃圾桶：**一格宽**，排在「批量编辑」左边（这一排靠右对齐，所以还要再往左让）。
     *
     * 只在一批节点被选中时出现，点一下删掉它们。
     */
    readonly trashButtons = new ButtonManager("screen", {
        kind: "row",
        x: 0,
        y: 14 + (40 + 6) * 2,
        cell: 40,
        height: 40
    });

    /**
     * 放大镜档位：**纵向**一列，贴左上角。
     *
     * 右上角被三排工具栏占着，塞进去会挤成一长条；纵向排也符合
     * "逐级放大"的语义。
     */
    readonly zoomButtons = new ButtonManager("screen", {
        kind: "column",
        x: 14,
        y: 14,
        size: 40,
        step: 46
    });

    /** 模式按钮当前是否可见（总览里不显示） */
    private modesVisible = false;

    /** 当前主指针 id；多指时只认第一根按下的指针，避免副手打断手势 */
    private activePointerId: number | null = null;

    /**
     * 第二根按在小窗倍数按钮上的指针 id。
     *
     * 小窗只在按住元素时出现，倍数按钮只能由另一根手指按；主指针继续拖节点，
     * 副指针单独走按钮的 press / release。
     */
    private zoomPointerId: number | null = null;

    /** 这次按下落在按钮上（松手时不要转发给子编辑器） */
    private buttonPressed = false;

    /** 拖节点/音符期间指针是否滑进了垃圾桶 */
    private dragOverTrash = false;

    /** 当前是否在拖节点/音符（不是轴向平移、不是放节点预览） */
    private nodeDragActive(): boolean {
        const editor = this.activatedEditor as unknown as {
            state?: EventCurveEditorState;
            dragGhost?: unknown;
        };

        return (
            !this.pan &&
            !this.dragPlaceMode &&
            !this.pendingPaste &&
            (editor.state === EventCurveEditorState.selecting ||
                !!editor.dragGhost)
        );
    }

    /** 按住"编辑"按钮拖到画布上放节点 */
    private dragPlaceMode = false;

    /** 点了"粘贴"按钮，等着在曲线上点目标位置 */
    private pendingPaste = false;

    /** 按住"粘贴"按钮拖出来放的（松手在画布上就粘） */
    private dragPasteMode = false;

    /** 这一次按下是为了定位粘贴（松手才真的粘） */
    private pasting = false;

    /**
     * 轴向拖动（select 模式下点空白处按住拖）。
     *
     * 拖什么看 `panAxis`：`"time"` 竖向拖时间（走 `timescroll` → 页面 seek），
     * `"x"` 横向平移值的窗口（改子编辑器的 `valueRange`，只是视图，不写谱面）。
     */
    private pan: {
        /** 按下位置（判方向用，拖动期间不变） */
        startX: number;
        startY: number;
        /** 上一次的位置（算增量用，会随拖动更新） */
        x: number;
        y: number;
        range: [number, number];
        /** `"free"` 模式下这一次拖动锁定的轴（定一次，拖动期间不变） */
        axis?: "x" | "time" | "free";
    } | null = null;

    private panBy(event: PointerEvent): void {
        const pan = this.pan;

        if (!pan) return;

        const point = this.pointerInBitmap(event);
        const axis =
            this.activatedEditor instanceof GeneralEventSequencesEditor
                ? "time"
                : this.panAxis === "free"
                  ? this.freePanAxis(pan, point)
                  : this.panAxis;

        // `"free"` 模式下位移还太小，方向未定 —— 这一帧先不动
        if (!axis) return;

        if (axis !== "x") {
            const timeRatio = this.activatedEditor.timeRatio;

            if (timeRatio) {
                // 事件画布的时间轴是向上递增的（`matrix` 里 `-timeRatio`），
                // 所以往下拖 = 时间前进，符号和音符画布相反
                const deltaBeats = (point.y - pan.y) / timeRatio;

                pan.y = point.y;

                if (Math.abs(deltaBeats) > 1e-6) {
                    this.scrollTimeBy(deltaBeats);
                }
            }
        }

        if (axis !== "time") {
            const anyEditor = this.activatedEditor as unknown as {
                valueRange?: [number, number];
                valueRatio?: number;
            };

            if (anyEditor.valueRange && anyEditor.valueRatio) {
                /*
                 * `pan.range` 是**按下时的快照**，所以这里必须用**累计位移**
                 *（`point.x - pan.x`，而 `pan.x` 保持按下的值不动）。
                 *
                 * 更新 `pan.x` 的话就变成"本帧增量 + 快照基准" —— 每帧只挪
                 * 一点点又退回去，表现为"横向拖不动、一直回弹"。
                 *
                 * 纵向不一样：`scrollTimeBy` 是**增量累加**，所以那边必须更新
                 * `pan.y`。
                 */
                const deltaValue = -(point.x - pan.x) / anyEditor.valueRatio;

                anyEditor.valueRange = [
                    pan.range[0] + deltaValue,
                    pan.range[1] + deltaValue,
                ];

                // 范围变了就立刻重算吸附表，别等 draw 里的 adjust 早退
                (
                    this.activatedEditor as unknown as {
                        refreshValueGrid?: () => void;
                    }
                ).refreshValueGrid?.();
            }
        }

        this.draw(this.lastBeats);
    }

    /**
     * `"free"` 模式下按**起始段的手势方向**决定这一次拖动锁哪个轴。
     *
     * 只判定一次，之后锁定到拖动结束 —— 每帧重算会在 20° 边界附近来回跳。
     */
    private freePanAxis(
        pan: NonNullable<typeof this.pan>,
        point: { x: number; y: number },
    ): "x" | "time" | "free" | null {
        if (pan.axis) return pan.axis;

        const dx = Math.abs(point.x - pan.startX);
        const dy = Math.abs(point.y - pan.startY);

        // 位移太小，方向不可信（刚按下时的抖动）
        if (Math.hypot(dx, dy) < 6) return null;

        const angle = (Math.atan2(dy, dx) * 180) / Math.PI;
        // 与横轴 / 纵轴的夹角（都取锐角）
        const fromX = Math.min(angle, 180 - angle);
        const fromY = Math.abs(angle - 90);

        pan.axis = fromX < 20 ? "x" : fromY < 20 ? "time" : "free";

        return pan.axis;
    }

    /**
     * 第一排：AUTO + 指针 / 框选 / 放置。
     *
     * **一排最多 8 个按钮** —— 40px 方块 + 6px 间隙 ×8 = 362px，两侧各 14px
     * 边距，390px 宽的窄屏刚好塞满；再加就会挤出左边缘。
     */
    private modeButtonList(): CanvasButton[] {
        const state = this.activatedEditor.state;
        const selecting = state === EventCurveEditorState.selecting;
        const scoping =
            state === EventCurveEditorState.selectScope ||
            state === EventCurveEditorState.selectingScope;

        return [
            /*
             * `AUTO`：值域自动跟随（`autoRangeEnabled`）。
             *
             * 它是**用户可调的状态**（不是内部属性），关掉之后值域就固定，
             * 横向边缘滚动才有意义。**松手也不自动恢复** —— 由用户自己再点开。
             *
             * 放在最左边（数组第一个 = 最左，`toolbar` 是右对齐、从左往右排）。
             */
            {
                id: "auto-range",
                label: "AUTO",
                active: !!(
                    this.activatedEditor as unknown as {
                        autoRangeEnabled?: boolean;
                    }
                ).autoRangeEnabled,
                onClick: () => {
                    const editor = this.activatedEditor as unknown as {
                        autoRangeEnabled?: boolean;
                    };

                    editor.autoRangeEnabled = !editor.autoRangeEnabled;
                    this.draw(this.lastBeats);
                },
            },
            {
                id: "select",
                icon: (selecting ? "selecting" : "select") as IconName,
                active: state === EventCurveEditorState.select || selecting,
                onClick: () => this.setMode("select")
            },
            {
                id: "scope",
                icon: (state === EventCurveEditorState.selectingScope
                    ? "selectingScope"
                    : "selectScope") as IconName,
                active: scoping,
                activeStyle:
                    scoping && this.activatedEditor.transientModeReturn !== null
                        ? "outline"
                        : "filled",
                onClick: () => this.setMode("scope")
            },
            {
                id: "edit",
                icon: "edit" as IconName,
                active: state === EventCurveEditorState.edit,
                activeStyle:
                    state === EventCurveEditorState.edit &&
                    this.activatedEditor.transientModeReturn !== null
                        ? "outline"
                        : "filled",
                // 按下"笔"之后可以拖到画布上放节点
                onPress: () => {
                    this.setMode("edit");
                    this.dragPlaceMode = true;
                },
                onRelease: (inside: boolean) => {
                    const placing = this.dragPlaceMode;

                    this.dragPlaceMode = false;

                    // 松手还在按钮上 = 普通点击（只切模式）
                    if (inside || !placing) {
                        this.activatedEditor.clearPreview();
                        this.draw();

                        return;
                    }

                    // 单次模式会在 commitPreview 里恢复原模式
                    this.activatedEditor.commitPreview();
                    this.draw();
                }
            }
        ];
    }

    /** 把 selecting / selectingScope 这类中间态收回到对应基础态 */
    private baseStateOf(state: EventCurveEditorState): EventCurveEditorState {
        if (state === EventCurveEditorState.selecting) {
            return EventCurveEditorState.select;
        }
        if (state === EventCurveEditorState.selectingScope) {
            return EventCurveEditorState.selectScope;
        }

        return state;
    }

    /**
     * 切模式。`edit` / `scope` 有单次与持久两态：
     *   · 不在该模式时点击 → 进入单次（蓝框），完成一次操作后恢复原模式；
     *   · 已在该模式时再点 → 切成持久（蓝底），不再自动退出。
     */
    private setMode(mode: "select" | "scope" | "edit"): void {
        const editor = this.activatedEditor;
        const current = this.baseStateOf(editor.state);

        if (mode === "select") {
            editor.state = EventCurveEditorState.select;
            editor.transientModeReturn = null;
        } else if (mode === "edit") {
            if (current === EventCurveEditorState.edit) {
                editor.transientModeReturn = null;
            } else {
                editor.state = EventCurveEditorState.edit;
                editor.transientModeReturn = current;
            }
        } else if (current === EventCurveEditorState.selectScope) {
            editor.transientModeReturn = null;
        } else {
            editor.state = EventCurveEditorState.selectScope;
            editor.selectState = editor.lastSelectState;
            editor.transientModeReturn = current;
        }

        this.draw();
    }

    /**
     * 切范围选择的合并方式，并进入 selectScope。
     *
     * 从别的模式进来算单次；已在 selectScope 时再点同一模式按钮才切持久。
     */
    private setSelectState(state: SelectState): void {
        const editor = this.activatedEditor;
        const current = this.baseStateOf(editor.state);
        const same = editor.selectState === state;

        if (current === EventCurveEditorState.selectScope) {
            if (same && editor.transientModeReturn !== null) {
                editor.transientModeReturn = null;
            }
        } else {
            editor.state = EventCurveEditorState.selectScope;
            editor.transientModeReturn = current;
        }

        editor.lastSelectState = state;
        editor.selectState = state;
        this.draw();
    }

    /**
     * 第二排：换线 / 轴向锁定 / 批量编辑。
     *
     * **一排最多 8 个按钮** —— 40px 方块 + 6px 间隙 ×8 = 362px，两侧各 14px
     * 边距，390px 宽的窄屏刚好塞满；再加就会挤出左边缘。
     */
    private navButtonList(): CanvasButton[] {
        const buttons: CanvasButton[] = [
            { id: "prev-line", icon: "previousLine", onClick: () => this.stepLine(-1) },
            { id: "current-line", label: `#${this.targetLine?.id ?? "-"}` },
            { id: "next-line", icon: "nextLine", onClick: () => this.stepLine(1) }
        ];

        /*
         * 总览（`general`）只负责"选层 / 进序列"，下面这两样在那里没有意义：
         *   · 轴向锁定 —— 总览不拖动时间轴
         *   · 详细信息 —— 总览里没有"选中节点"
         * 所以只在具体序列的编辑器里追加。
         */
        if (!this.modesVisible) return buttons;

        /*
         * 剪贴板相关的成员只存在于泛型子类 `EventSequenceEditor<VT>` 上，
         * 这里拿到的 `activatedEditor` 是基类类型，收窄一次比给基类加空实现干净。
         */
        const editor = this.activatedEditor as unknown as {
            nodesSelection: Set<unknown>;
            clipboard: Set<unknown> | null;
            copy: () => void;
        };

        buttons.push(
            {
                // 方向箭头直白表示"现在能往哪边拖"；四向箭头 = 按手势判
                id: "axis-lock",
                icon: (this.panAxis === "x"
                    ? "axisX"
                    : this.panAxis === "free"
                      ? "axisFree"
                      : "axisTime") as IconName,
                onClick: () => {
                    // 时间 → 横向 → 自由 → 时间
                    this.panAxis =
                        this.panAxis === "time"
                            ? "x"
                            : this.panAxis === "x"
                              ? "free"
                              : "time";
                    this.draw();
                }
            },
            {
                /*
                 * 同值联动：连续同值的节点变紫，拖其中一个整组一起动。
                 * 只有数值事件有"同值"语义（文本 / 颜色没有），基类的判断
                 * 默认返回 false，所以这里不需要按类型分支。
                 *
                 * 图标是手画的：绑定 = 实心圆，未绑定 = 空心圆 + 中间一条实线。
                 */
                id: "same-value",
                // 靠图标区分状态就够了（active 会让底色变蓝，和实心圆叠在一起太花）
                paint: (context, x, y, size, color) => {
                    const radius = size / 2;
                    const lineWidth = Math.max(1.5, size * 0.09);

                    context.save();
                    context.strokeStyle = color;
                    context.fillStyle = color;
                    context.lineWidth = lineWidth;

                    if (this.activatedEditor.sameValueLinked) {
                        context.beginPath();
                        context.arc(x, y, radius, 0, Math.PI * 2);
                        context.fill();
                    } else {
                        context.beginPath();
                        context.arc(
                            x,
                            y,
                            radius - lineWidth / 2,
                            0,
                            Math.PI * 2
                        );
                        context.stroke();

                        context.beginPath();
                        context.moveTo(x - radius, y);
                        context.lineTo(x + radius, y);
                        context.stroke();
                    }

                    context.restore();
                },
                onClick: () => {
                    this.activatedEditor.sameValueLinked =
                        !this.activatedEditor.sameValueLinked;
                    this.draw();
                }
            },
            {
                // 复制当前选中的节点（粘到别处）
                id: "copy",
                icon: "copy" as IconName,
                disabled: editor.nodesSelection.size === 0,
                onClick: () => {
                    editor.copy();
                    this.draw();
                }
            },
            {
                /*
                 * 两种用法：
                 *   · 点一下 → 进入"待粘贴"，再在曲线上点目标位置（松手才粘）
                 *   · 按住拖到画布上 → 松手就在那里粘
                 */
                id: "paste",
                icon: "paste" as IconName,
                disabled: (editor.clipboard?.size ?? 0) === 0,
                onPress: () => {
                    this.pendingPaste = true;
                    this.dragPasteMode = true;
                },
                onRelease: (inside: boolean) => {
                    const dragging = this.dragPasteMode;

                    this.dragPasteMode = false;

                    if (inside) {
                        // 松手还在按钮上 = 普通点击，留着待粘贴等下一次点画布
                        this.draw();

                        return;
                    }

                    const pasteEditor = this.activatedEditor as unknown as {
                        paste: (d?: boolean, k?: boolean) => void;
                        pastePreviewMode: boolean;
                        previewPoint: unknown;
                    };

                    if (dragging && pasteEditor.previewPoint) {
                        this.activatedEditor.clearPreview();
                        pasteEditor.paste(false, false);
                    }

                    pasteEditor.pastePreviewMode = false;
                    this.pendingPaste = false;
                    this.draw();
                }
            }
        );

        return buttons;
    }

    /** 第三排：三种范围选择方式（点一下就进 selectScope） */
    /**
     * 当前框选了几个节点。
     *
     * `activatedEditor` 的静态类型是基类 `EventSequenceEditorBase`，而
     * `nodesSelection` 只挂在 `EventSequenceEditor` 上；`init()` 阶段它可能
     * 还是 `undefined`（第一次 `draw` 由 `set activatedEditor` 触发），所以
     * 这里用可选链兜住。
     */
    private nodeSelectionSize(): number {
        return (this.activatedEditor as any)?.nodesSelection?.size ?? 0;
    }

    /** 垃圾桶按钮：有框选、或正在拖节点时才给 */
    private trashButtonList(): CanvasButton[] {
        if (this.nodeSelectionSize() === 0 && !this.nodeDragActive()) return [];

        return [
            {
                id: "trash",
                icon: "trash",
                onClick: () => this.deleteSelected(),
            },
        ];
    }

    /** 删掉当前框选的节点（一条 `MultiNodeDeleteOperation`，背靠背成对删） */
    private deleteSelected(): void {
        const editor = this.activatedEditor as unknown as {
            nodesSelection?: Set<EventStartNode<any>>;
            dispatchEvent?: (event: any) => boolean;
        };
        const nodes = [...(editor?.nodesSelection ?? [])];

        if (nodes.length === 0) return;

        this.operationList.do(new O.MultiNodeDeleteOperation(nodes));

        editor.nodesSelection?.clear();
        /*
         * 由**子编辑器**派发：页面用 `addEventListenerForAll` 挂在子编辑器上，
         * 外层派发收不到。
         */
        editor.dispatchEvent?.(
            new KPANodeScopeselectedEvent(
                (editor.nodesSelection ?? new Set()) as Set<any>,
            ),
        );
        this.draw(this.lastBeats);
    }

    /** 「批量编辑」按钮：框选到节点才给 */
    private multiButtonList(): CanvasButton[] {
        const count = this.nodeSelectionSize();

        if (count === 0) return [];

        return [
            {
                id: "multi-edit",
                icon: "multiEdit",
                // 两格宽：左边图标、右边数量
                paint: (context, x, y, _size, color) =>
                    drawIconWithCount(
                        context,
                        "multiEdit",
                        x,
                        y,
                        color,
                        count,
                    ),
                onClick: () =>
                    this.dispatchEvent(new KPAEvent("multiedit")),
            },
        ];
    }

    private scopeButtonList(): CanvasButton[] {
        const buttons: CanvasButton[] = (
            [
                ["scope-replace", SelectState.replace, "scopeReplace"],
                ["scope-add", SelectState.extend, "scopeAdd"],
                ["scope-sub", SelectState.exclude, "scopeSub"],
            ] as const
        ).map(([id, state, icon]) => ({
            id,
            icon: icon as IconName,
            active:
                this.activatedEditor.state ===
                    EventCurveEditorState.selectScope &&
                this.activatedEditor.selectState === state,
            onClick: () => this.setSelectState(state)
        }));

        // 第二排已经有 7 个按钮，详细信息挪到第三排末尾
        buttons.push({
            id: "inspect",
            icon: "info" as IconName,
            disabled: !this.activatedEditor.selectedNode,
            onClick: () => this.dispatchEvent(new Event("inspect"))
        });

        return buttons;
    }

    /** 换判定线：改自己的 target，再发事件让页面回灌 `selectedLineId` */
    private stepLine(delta: number): void {
        const chart = this.operationList?.chart;

        if (!chart) return;

        const lines = [...chart.judgeLines].sort((a, b) => a.id - b.id);
        const index = lines.findIndex((line) => line === this.targetLine);

        if (index < 0) return;

        const next = lines[(index + delta + lines.length) % lines.length];

        if (!next || next === this.targetLine) return;

        this.changeTarget({ judgeLine: next });
        this.dispatchEvent(
            Object.assign(new Event("targetchange"), { judgeLine: next })
        );
        this.draw();
    }

    private drawToolbars(): void {
        // 外层自己**没有** `context` 字段（那是子编辑器的），从 canvas 现取
        const context = this.canvas.getContext("2d");

        if (!context) return;

        this.modeButtons.setViewportWidth(this.logicalWidth);
        this.navButtons.setViewportWidth(this.logicalWidth);

        // 总览里模式没用（只能选层 / 进序列），把换线那排顶到第一行
        this.modesVisible = this.activatedEditor !== this.general;
        this.navButtons.setLayout({
            kind: "toolbar",
            size: 40,
            margin: 14,
            y: this.modesVisible ? 14 + 40 + 6 : 14,
            gap: 6,
            align: "right"
        });

        context.save();
        this.setScreenTransform(context);

        if (this.modesVisible) {
            this.modeButtons.draw(context, this.modeButtonList());
        }

        this.navButtons.draw(context, this.navButtonList());

        // 框选在总览里也没意义：那里选的是"层"，不是节点
        if (this.modesVisible) {
            this.scopeButtons.draw(context, this.scopeButtonList());
        }

        const zoomButtons = this.activatedEditor.magnifierButtons();
        const [, insetTop] = insetRect(
            this.activatedEditor.innerWidth,
            this.activatedEditor.innerHeight,
            10,
            this.activatedEditor.magnifier.pointer
        );
        const zoomStep = 44;
        const zoomCount = zoomButtons.length;
        const zoomHeight = zoomCount > 0 ? (zoomCount - 1) * zoomStep + 40 : 0;

        this.zoomButtons.setLayout({
            kind: "column",
            x: 14,
            y: Math.max(14, insetTop - 8 - zoomHeight),
            size: 40,
            step: zoomStep
        });
        this.zoomButtons.draw(context, zoomButtons);

        /*
         * 「批量编辑」：框选组靠右（3 格 + 2 道缝 = 132），所以它排在左边一格：
         * width - 右边距 - 组宽 - 间隙 - 自身宽（两格 = 86）。
         */
        if (this.nodeSelectionSize() > 0 || this.nodeDragActive()) {
            /*
             * 放到第四排：第三排是 4 个框选按钮（含详细信息），窄屏上
             * 「批量编辑」和垃圾桶会盖住它们，下移一排最稳。
             */
            const y = 14 + (40 + 6) * 3;
            const x = this.logicalWidth - 14 - 132 - 6 - 86;

            this.multiButtons.setLayout({
                kind: "row",
                x,
                y,
                cell: 86,
                height: 40
            });
            this.multiButtons.draw(context, this.multiButtonList());

            // 垃圾桶排在「批量编辑」左边一格
            this.trashButtons.setLayout({
                kind: "row",
                x: x - 6 - 40,
                y,
                cell: 40,
                height: 40
            });
            this.trashButtons.draw(context, this.trashButtonList());
        }

        context.restore();
    }

    /** 事件坐标 -> 位图像素坐标（按钮是屏幕空间画的） */
    private pointerInBitmap(event: PointerEvent): { x: number; y: number } {
        const rect = this.canvas.getBoundingClientRect();
        const scaleX = rect.width ? this.logicalWidth / rect.width : 1;
        const scaleY = rect.height ? this.logicalHeight / rect.height : 1;

        return {
            x: (event.clientX - rect.left) * scaleX,
            y: (event.clientY - rect.top) * scaleY
        };
    }

    /**
     * 滚轮滑时间。
     *
     * delta 从**外层**派发：三个子编辑器是各自独立的 `EventTarget`，
     * 它们派的事件到不了页面（页面监听的是外层这个实例）。
     */
    wheelHandler(event: WheelEvent): boolean {
        if (event.ctrlKey) return false;

        event.preventDefault();
        event.stopPropagation();

        const editor = this.activatedEditor;

        if (this.panAxis === "x") return true;

        const sign = this.wheelReversed ? -1 : 1;
        const deltaBeats = (event.deltaY / 100) * (editor.timeSpan / 10) * sign;

        this.scrollTimeBy(deltaBeats);

        return true;
    }

    /**
     * 滑时间：**自己先重画**，再把事件抛给页面去 seek。
     *
     * 只派事件是不够的 —— 页面 seek 之后要靠播放器的 `drawn` 回来重绘，
     * 而 `drawn` 在暂停时不一定触发（还有 `showingGrid` 之类的开关），
     * 结果就是"进度动了、画布没动"。
     */
    scrollTimeBy(deltaBeats: number): void {
        this.lastBeats = (this.lastBeats ?? 0) + deltaBeats;

        /*
         * `easing` 序列**不对轴音乐** —— 它的时间轴是缓动曲线自己的参数，
         * 竖向拖画布只是平移视图，不该让播放器跟着 seek。
         */
        if (this.activatedEditor.type !== EventType.easing) {
            this.dispatchEvent(Object.assign(new Event("timescroll"), { deltaBeats }));
        }

        this.draw(this.lastBeats);
    }

    get activatedEditor() {
        return this._selectedEditor;
    }
    set activatedEditor(val) {
        if (val === this._selectedEditor) return;
        if (this._selectedEditor) this._selectedEditor.active = false;
        this._selectedEditor = val;
        val.active = true;
        this.draw();
    }
    selectedLayer: LayerID = "0";
    draw(beats?: number) {
        beats = beats || this.lastBeats;
        this.lastBeats = beats;

        /*
         * 放大镜：只推进 0.4s 动画。缩放围绕"按住的那一点"由子编辑器的
         * `updateMatrix` 完成，这里不再改 `timeBasis` —— 画面不会跳。
         */
        const editor = this.activatedEditor;

        editor.magnifier.tick();

        if (editor === this.easing) {
            this.easing.draw(this.easingBeats);
        } else {
            /*
             * 相对化序列（uniform / 视频 alpha·dim）内部是**局部时间**。
             * 减掉基准之后，播放头才落在序列自己坐标系里的正确位置。
             *
             * `axisOffset` 是给 `drawCoordination` 画第二套数字用的，
             * 单序列编辑器两边同源，直接同步过来。
             */
            editor.axisOffset = editor.timeOffset;
            editor.draw(beats - editor.timeOffset);
        }

        // 预览准星画在节点之上（子编辑器的 draw 用完自己的变换后会还原）
        editor.drawPreviewMarker();

        // 局部视图盖在内容上、按钮下面
        editor.drawMagnifier();

        // 按钮画在**屏幕坐标**上（子编辑器的 draw 里是相机变换），所以放在最后、单独复位
        this.drawToolbars();
    }
    targetLine: JudgeLine;
    changeTarget(options: ChangeTargetOptions) {
        const chart = this.operationList.chart;
        const targetLine = options.judgeLine ?? this.targetLine;
        const targetLayer = options.layerID ?? this.selectedLayer;

        /*
         * 换判定线 / 换层：所有编辑器的「序列原点」先回到全局时间。
         *
         * 相对化序列（uniform / 视频 alpha·dim）由 `changeEffectActively` /
         * `changeVideoActively` 在点进去时重新设；这里不清的话，从视频序列
         * 切回普通层之后时间轴还会带着旧的基准偏移。
         */
        for (const editor of this.editors) editor.timeOffset = 0;
        // 速度
        this.speed.targetLine = targetLine;
        this.speed.target = targetLine.speedSequence ??=
            chart.createEventNodeSequence(
                EventType.speed,
                `#${targetLine.id}.speed`,
            ) as SpeedENS;

        const oldTargetLine = this.targetLine;
        const oldSelectedLayer = this.selectedLayer;

        this.targetLine = targetLine;
        this.selectedLayer = targetLayer;
        this.general.targetLine = targetLine;
        this.general.layer = targetLayer;

        const layerType = (layerId: LayerID) => {
            // `glb` / `ezn` / `vdo` 都不挂在某条判定线上，归到同一类（切层时不重建序列）
            if (layerId === "glb" || layerId === "ezn" || layerId === "vdo") return 2;

            return layerId === "ex" ? 1 : 0;
        };

        if (targetLayer === "ex") {
            // 缩放
            (["scaleX", "scaleY"] as const).forEach((type) => {
                const seq = this[type];
                seq.targetLine = targetLine;
                seq.target = targetLine.extendedLayer[type] ??=
                    chart.createEventNodeSequence(
                        EventType[type],
                        `#${targetLine.id}.ex.${type}`,
                    );
                // Kipphi 2.x谱面中所有判定线都默认带有缩放序列，但为了兼容性，保留这句。
                // 理论上不需要，因为创建谱面的时候已经补上了这两个序列
            });

            // 文本
            this.text.targetLine = targetLine;
            this.text.target = targetLine.extendedLayer.text;
            // 这里不要检测不存在创建，因为可能并不需要这么一个序列，而前面几种序列是刚需
            // 颜色事件
            this.color.targetLine = targetLine;
            this.color.target = targetLine.extendedLayer.color;
            // 颜色事件也是，并非刚需
        } else if (
            targetLayer !== "glb" &&
            targetLayer !== "eff" &&
            targetLayer !== "ezn" &&
            targetLayer !== "vdo"
        ) {
            // 全局层、特效层、模板缓动层、视频层都没有目标判定线

            // 前四个类型
            (["moveX", "moveY", "alpha", "rotate"] as const).forEach((type) => {
                const seq = this[type];
                seq.targetLine = targetLine;
                const layer = (targetLine.eventLayers[targetLayer] ??= {});
                seq.target = layer[type];
                // 这里不要创建序列，因为可能不需要序列
            });
        }

        if (layerType(targetLayer) !== layerType(oldSelectedLayer)) {
            this.changeTypeActively("general");
        }

        //*/

        this.draw();
    }

    public buffer: string[] = [];
    notify(str: string) {
        this.buffer.push(str);
    }

    /**
     * 把用户改过的键位下发给**所有子编辑器**。
     *
     * 键盘是每个子编辑器各自监听的（只有激活的那个会响应），所以覆盖项得
     * 逐个写进它们的 `hotkeyOverrides`。
     */
    set hotkeyOverrides(overrides: HotkeyOverrides) {
        for (const editor of this.editors) {
            editor.hotkeyOverrides = overrides;
        }
    }

    /** 所有子编辑器（`addEventListenerForAll` 和重置 `timeOffset` 共用） */
    private get editors(): EventSequenceEditorBase[] {
        return [
            this.moveX,
            this.moveY,
            this.alpha,
            this.rotate,
            this.speed,
            this.easing,
            this.bpm,
            this.text,
            this.color,
            this.scaleX,
            this.scaleY,
            this.video,
            this.videoAlpha,
            this.videoDim,
            // eff 层的临时编辑器也要派发 nodeselected / 接收键位与重置偏移，
            // 否则桌面端点特效节点收不到选中事件，侧栏打不开。
            this.effectShader,
            this.effectVar,
        ];
    }

    addEventListenerForAll<T extends keyof KPANodeEventMap>(
        type: T,
        listener: (event: KPANodeEventMap[T]) => void,
        options?: EventListenerOptions,
    ): void {
        for (const editor of this.editors) {
            editor.addEventListener(type, listener, options);
        }
    }
    returnToGeneralActively() {
        this.changeTypeActively("general");
    }

    /**
     * 自定义着色器源码解析器。
     *
     * 画布自己拿不到谱面包里的 `.glsl`：内置着色器能直接从 kipphi-player
     * 的表里取，自定义路径只能由页面（播放器注册表 / 谱面包读取）注入。
     */
    private shaderResolver:
        | ((name: string) => EffectShader | null | Promise<EffectShader | null>)
        | null = null;
    private shaderUniformCache = new Map<string, ShaderUniform[]>();
    private shaderUniformPending = new Set<string>();
    private shaderUniformFailed = new Set<string>();
    private shaderUniformRequests = new Map<string, Promise<ShaderUniform[] | null>>();

    setShaderResolver(
        resolver:
            | ((name: string) => EffectShader | null | Promise<EffectShader | null>)
            | null,
    ) {
        this.shaderResolver = resolver;
        this.shaderUniformCache.clear();
        this.shaderUniformPending.clear();
        this.shaderUniformFailed.clear();
        this.shaderUniformRequests.clear();
        this.draw(this.lastBeats);
    }

    /**
     * 取某个着色器声明的 uniform 列表。
     *
     * 内置的同步就有；自定义的是异步读文件 —— 首次返回 `null` 并后台解析，
     * 解析完成后自动重画一次（暂停状态下也能看到「未创建」的提示）。
     */
    getShaderUniforms(name: string): ShaderUniform[] | null {
        if (!name) return [];

        const cached = this.shaderUniformCache.get(name);
        if (cached) return cached;

        const builtin = builtinShaderUniforms(name);
        if (builtin) {
            this.shaderUniformCache.set(name, builtin);
            return builtin;
        }

        if (
            this.shaderUniformPending.has(name) ||
            this.shaderUniformFailed.has(name)
        ) {
            return null;
        }

        if (!this.shaderResolver) return null;

        void this.resolveShaderUniforms(name);

        return null;
    }

    /**
     * 等待某个着色器声明的 uniform 列表。
     *
     * 与 {@linkcode getShaderUniforms} 的区别：不返回「等待中」的 `null`，
     * 而是直接等解析结束。解析失败 / 没有解析器时返回 `null`，调用方据此
     * 判断「不知道 uniform，别动已有变量」。
     */
    resolveShaderUniforms(name: string): Promise<ShaderUniform[] | null> {
        if (!name) return Promise.resolve([]);

        const cached = this.shaderUniformCache.get(name);
        if (cached) return Promise.resolve(cached);

        const builtin = builtinShaderUniforms(name);
        if (builtin) {
            this.shaderUniformCache.set(name, builtin);
            return Promise.resolve(builtin);
        }

        const existing = this.shaderUniformRequests.get(name);
        if (existing) return existing;

        const resolver = this.shaderResolver;
        if (!resolver) return Promise.resolve(null);

        this.shaderUniformPending.add(name);
        const request = Promise.resolve()
            .then(() => resolver(name))
            .then((shader) => {
                if (!shader) return null;

                const uniforms = shaderUniformsOf(shader);
                this.shaderUniformCache.set(name, uniforms);
                this.shaderUniformFailed.delete(name);

                return uniforms;
            })
            .catch(() => {
                this.shaderUniformFailed.add(name);

                return null;
            })
            .finally(() => {
                this.shaderUniformRequests.delete(name);
                this.shaderUniformPending.delete(name);
                this.draw(this.lastBeats);
            });

        this.shaderUniformRequests.set(name, request);

        return request;
    }
    changeLayerActively(layer: LayerID) {
        this.changeTarget({ layerID: layer });
        this.dispatchEvent(new KPALayerChangeEvent(layer));
    }
    /**
     * 从 eff 概览点进某条序列：把它绑到对应的临时编辑器上。
     *
     * @param offsetBeats 序列第 0 拍对应谱面第几拍。uniform 是**局部时间**（0 = 该
     *   特效段的 `startTime`），所以这里传段的起点；特效序列本身是全局时间，传 0。
     */
    changeEffectActively(
        sequence: EventNodeSequence<any>,
        kind: "shader" | "var",
        offsetBeats = 0,
    ) {
        const editor = kind === "shader" ? this.effectShader : this.effectVar;
        const target = editor as unknown as EventSequenceEditor<any>;
        target.targetLine =
            this.targetLine ?? this.operationList.chart.judgeLines[0];
        target.target = sequence;
        target.timeOffset = offsetBeats;
        this.activatedEditor = editor;
    }

    /**
     * 从 `vdo` 概览点进某条视频的 `alpha` / `dim`。
     *
     * 和 `changeEffectActively` 一个路子，区别是这两条序列的时间基准是**视频起点**，
     * 所以 `timeOffset` 记的是 `video.startBeats` —— 时间轴才能同时显示 local / global。
     */
    changeVideoActively(video: BgVideo, channel: "alpha" | "dim") {
        const sequence = channel === "alpha" ? video.alpha : video.dim;
        if (!sequence) return;

        const editor = channel === "alpha" ? this.videoAlpha : this.videoDim;

        editor.targetLine =
            this.targetLine ?? this.operationList.chart.judgeLines[0];
        editor.target = sequence;
        editor.timeOffset = video.startBeats;
        this.activatedEditor = editor;
    }

    changeTypeActively(type: EventTypeName | "general") {
        const editor = this[type] as EventSequenceEditorBase | undefined;
        // 没有对应编辑器就什么都别做：概览里点到的可能只是条只读条带，
        // 赋成 undefined 之后下一次 mousemove 就会炸在 activatedEditor 上
        if (!editor) return;
        this.activatedEditor = editor;

        this.dispatchEvent(new KPAEventTypeChangeEvent(type));
    }
    override addEventListener<T extends keyof KPANodeEventMap>(
        type: T,
        callback: (event: KPANodeEventMap[T]) => void,
    ): void {
        super.addEventListener(type, callback);
    }
}

export enum EventCurveEditorState {
    select,
    selecting,
    edit,
    flowing,
    selectScope,
    selectingScope,
}

const lengthOf = (range: readonly [number, number]) => range[1] - range[0];
const medianOf = (range: readonly [number, number]) =>
    (range[0] + range[1]) / 2;
const percentileOf = (range: readonly [number, number], percent: number) =>
    range[0] + lengthOf(range) * percent;
/**
 * 对于一个值，在一系列可吸附值上寻找最接近的值
 * @param sortedAttachable
 * @param value
 * @returns
 */
const computeAttach = (sortedAttachable: number[], value: number) => {
    const len = sortedAttachable.length;
    if (len === 0) return value;
    if (value < sortedAttachable[0]) {
        return sortedAttachable[0];
    }
    for (let i = 0; i < len - 1; i++) {
        const cur = sortedAttachable[i];
        if (value === cur) {
            return cur;
        }
        const next = sortedAttachable[i + 1];
        if (value > cur && value < next) {
            return value - cur < next - value ? cur : next;
        }
    }
    if (value > sortedAttachable[len - 1]) {
        return sortedAttachable[len - 1];
    }
};
/**
 * 生成可吸附值
 * @param linear 一次函数的两个系数
 * @param range 显示范围
 */
/**
 * 去掉浮点误差的尾巴：保留 6 位小数。
 *
 * `1.1 * 3` 会得到 `3.3000000000000003`，一路带到网格标签、节点值、导出的
 * 谱面里都非常难看。所有"算出来的值"落盘 / 落屏之前都过一遍这里。
 */
export function roundValue(value: number): number {
    if (!Number.isFinite(value)) return value;

    return Math.round(value * 1e6) / 1e6;
}

function generateAttachable(
    linear: [k: number, b: number],
    range: readonly [number, number],
) {
    const k = linear[0],
        b = linear[1];
    const left = range[0],
        right = range[1];
    if (k <= 1e-6) {
        return [left, b, right];
    }
    const startingX = Math.floor((left - b) / k);
    const attachable: number[] = [];
    for (let i = startingX; ; i++) {
        // 累加出来的值每次都过一遍 `roundValue`，别让误差滚雪球
        const val = roundValue(k * i + b);
        attachable.push(val);
        if (val > right) break;
    }
    return attachable;
}

/** 值网格线太少就补密（放大后只剩两三根线没参考意义） */
export const GRID_MIN_LINES = 5;
/** 超过这个条数说明 1x 的密度本身就不合理，放弃加密 */
export const GRID_MAX_LINES = 50;

/**
 * 放大时该用多细的值网格。
 *
 * 规则（按需求定的）：
 *   · 加密后总条数 **超过 50** → 认为 1x 时设的密度本来就不合理，**不加密**；
 *   · 不到 **5 条** → 继续试 3 / 4 / 5 倍，别让画面空荡荡；
 *   · 步长优先保持**整数**：`baseSpan` 能被倍数整除才用，否则退到 3 倍、5 倍；
 *   · `baseSpan === 1` 是例外，此时允许小数（0.5 / 0.25…）。
 *
 * 抽成纯函数是为了能直接测（编辑器实例要 canvas / operationList，太重）。
 *
 * @param baseSpan    1x 时的值网格间隔
 * @param zoom        当前放大倍数（<= 1 表示没放大）
 * @param rangeLength 值域长度，用来估算条数
 */
export function chooseGridStep(
    baseSpan: number,
    zoom: number,
    rangeLength: number,
): number {
    if (!(zoom > 1) || !(baseSpan > 0) || !(rangeLength > 0)) return baseSpan;

    const lines = (step: number) => rangeLength / step;
    const tooMany = (step: number) => lines(step) > GRID_MAX_LINES;

    /*
     * 候选倍数：
     *   · `baseSpan === 1` → 只可能靠小数加密；
     *   · 其它情况优先挑能**整除** `baseSpan` 的倍数，网格才落在整数上。
     */
    const candidates: number[] = [];

    if (baseSpan === 1) {
        for (let m = 2; m <= 64; m *= 2) candidates.push(m);
    } else {
        for (const m of [2, 3, 4, 5, 6, 8, 10, 12, 16, 20, 25, 32, 50]) {
            if (baseSpan % m === 0) candidates.push(m);
        }

        // 谁都不整除（比如 7）→ 允许步长带小数
        if (candidates.length === 0) {
            for (let m = 2; m <= 32; m *= 2) candidates.push(m);
        }
    }

    let chosen = baseSpan;

    for (const m of candidates) {
        if (m < zoom) continue; // 还没到当前放大倍数

        const step = baseSpan / m;

        // 再细就过密：说明 1x 的密度本来就不合理，整体放弃
        if (tooMany(step)) break;

        chosen = step;

        // 条数够了就收（不到 5 条就继续升倍）
        if (lines(step) >= GRID_MIN_LINES) break;
    }

    return chosen;
}

function divideOrMul(gridSpan: number, maximum: number) {
    const m = Math.floor(maximum);
    if (m === 0) {
        const times = Math.floor(1 / maximum);
        return gridSpan * times;
    }
    if (isNaN(gridSpan) || isNaN(m)) {
        debugger;
    }
    if (!Number.isInteger(gridSpan)) {
        return gridSpan / m;
    } else {
        // 有的时候maximum莫名其妙整的特大，采取这种方式
        if (gridSpan < maximum) {
            return 1;
        }
        for (let i = m; i >= 1; i--) {
            if (gridSpan % i === 0) {
                return gridSpan / i;
            }
        }
        return gridSpan;
    }
}

/**
 * 从当前帧内的节点值里挑一个"能整除最多值"的网格步长。
 *
 * **负值必须先取绝对值**：`anything % -1 === 0` 恒成立，往左拖把节点拖成
 * 负数之后，`-1` 会以"整除所有值"的身份被选中，再经 `divideOrMul` 变成 1
 * —— 网格立刻密铺满整个画布（往右拖不会触发，因为正数取模不恒为零）。
 *
 * @param values      当前帧内的节点值（可能含负数）
 * @param baseSpan    该事件类型的默认步长
 * @param rangeLength 值域长度，用来估算"画面里放几条线合适"
 */
export function pickValueGridSpan(
    values: number[],
    baseSpan: number,
    rangeLength: number,
): number {
    let span = baseSpan;
    let priority = 0;

    for (const raw of values) {
        /*
         * 节点值本身可能带误差（拖到 5.5 实际是 5.500000000000001），先规整再
         * 参与整除判断 —— 否则会挑出 `1.1000000000000003` 这种步长。
         */
        const candidate = roundValue(Math.abs(raw));

        if (!(candidate > 0)) continue;

        const hits = values.reduce(
            (acc, cur) => (cur % candidate === 0 ? acc + 1 : acc),
            0,
        );

        if (hits > priority * 1.2) {
            priority = hits;
            span = candidate;
        }
    }

    span = roundValue(divideOrMul(span, 10 / (rangeLength / span)));

    // 兜底：负 / NaN / 0 一律退回类型默认步长
    return span > 0 && Number.isFinite(span) ? span : baseSpan;
}

export abstract class EventSequenceEditorBase extends EventTarget {
    targetLine: JudgeLine;

    /**
     * 用户在设置里改过的键位（只放覆盖项，其余走 `DEFAULT_HOTKEYS`）。
     *
     * 放在基类是因为 `EventSequenceEditors` 要把它下发给**所有**子编辑器，
     * 而那个集合的类型是基类。
     */
    hotkeyOverrides: HotkeyOverrides = {};

    innerHeight: number;
    innerWidth: number;

    readonly context: CanvasRenderingContext2D;
    timeRatio: number;

    timeSpan: number;

    /**
     * 画布底色。
     *
     * 页面按主题设置（暗色 `rgb(40,40,40)` / 亮色浅灰），默认沿用原来的
     * `#333d`，不设置时行为不变。
     */
    backgroundColor = "#333d";

    /**
     * 平移视野（边缘滚动用）。
     *
     * **放大时必须连 `zoomAnchor` 一起移** —— 网格的遍历范围是以它为中心算的，
     * 只改 `lastBeats` 的话视野和吸附表都不动，指针越界后永远吸到表尾
     *（表现为"抖着滚不出去"）。
     */
    scrollView(dy: number): void {
        this.lastBeats += dy;

        if (this.magnifier.zooming && this.zoomAnchor) {
            this.zoomAnchor = {
                x: this.zoomAnchor.x,
                y: this.zoomAnchor.y + dy,
            };
        }
    }



    /**
     * 网格 / 轴线的颜色。
     *
     * 默认 `#EEE` 是给深色底设计的；亮色主题下换成深灰，否则几乎看不见。
     */
    gridColor = "#EEE";

    /**
     * 轴向锁定（和音符编辑器同一套语义）：
     *   · `"time"` —— 滚轮/拖动滑时间；
     *   · `"x"`    —— 时间锁住，只允许横向平移。
     */
    /**
     * 轴向锁定：
     *   · `"time"` —— 只滚时间；
     *   · `"x"`    —— 只滚横向（值的窗口）；
     *   · `"free"` —— 按手势方向自动判：与某一轴夹角 < 20° 就锁那一轴，
     *                否则两轴同时平移（默认）。
     */
    panAxis: "time" | "x" | "free" = "free";

    /**
     * 同值联动：开启后，**连续同值**的节点视为一组 —— 拖任意一个就整组
     * 一起改值，这些段也画成紫色。
     *
     * 放在基类是因为按钮栏（`EventSequenceEditors`）只能拿到基类类型；
     * 「是不是一组」的判断在数值子类里（`isSameValueLinked`）。
     */
    sameValueLinked = false;

    /**
     * 单次模式完成后要恢复到的状态；`null` 表示当前模式是持久的。
     *
     * 用于 `edit` / `selectScope` 两个按钮：第一次点进入单次（蓝框），
     * 再点一次清空此字段变成持久（蓝底）；完成一次操作后恢复到这里的状态。
     */
    transientModeReturn: EventCurveEditorState | null = null;

    /** 放大镜：按住节点时放大主视图 + 侧边局部视图（和音符画布同一套） */
    readonly magnifier = new Magnifier();

    /**
     * 主视图放大时的缩放中心（按下那一刻）。
     *
     * 局部视图用 `magnifier.anchor` 跟手，主视图必须用这个固定值 ——
     * 否则拖动时视野会跟着节点一起跑（自激）。
     *
     * 缩放本身由 `updateMatrix` 围绕"按住的那一点"完成，不再改 `timeBasis`。
     */
    protected zoomAnchor: { x: number; y: number } | null = null;

    /**
     * 缩放中心在画布上的**屏幕位置**（按下那一刻，锁死）。
     *
     * 不能用 `magnifier.pointer`：那个拖动时每帧更新（局部视图靠它选角落），
     * 拿它当缩放中心会让画面跟着鼠标一起跑 —— 表现为"元素飞到对侧"。
     */
    protected zoomPointer: { x: number; y: number } | null = null;

    /** 松手 / 取消选中：收起放大镜 */
    resetMagnifier(): void {
        this.zoomAnchor = null;
        this.zoomPointer = null;
        this.magnifier.reset();
    }

    /** 侧边局部放大视图（按住节点时才有） */
    drawMagnifier(): void {
        if (!this.magnifier.active) return;

        const rect = insetRect(
            this.innerWidth,
            this.innerHeight,
            10,
            this.magnifier.pointer
        );
        const { context } = this;

        // 工具栏和局部视图都画在**屏幕坐标**上（子编辑器 draw 里是相机变换）
        context.save();
        this.setScreenTransform(context);

        this.magnifier.drawInset(context, rect, (inner, scale, anchor) =>
            this.paintMagnified(inner, scale, anchor, rect[2])
        );

        context.restore();
    }

    /**
     * 局部视图的内容。
     *
     * 调用时原点已在框中心、`scale` 是相对主视图的倍率。
     * 基类只标一个中心点，数值子类补网格和节点。
     */
    protected paintMagnified(
        context: CanvasRenderingContext2D,
        _scale: number,
        _anchor: { x: number; y: number },
        _size: number
    ): void {
        context.fillStyle = "#4c8dff";
        context.beginPath();
        context.arc(0, 0, 5, 0, Math.PI * 2);
        context.fill();
    }

    /** 档位切换的 0.4s 动画：逐帧重绘直到插值结束 */
    protected animateZoom(): void {
        if (!this.magnifier.animatingNow) return;
        if (typeof requestAnimationFrame !== "function") return;

        requestAnimationFrame(() => {
            if (!this.magnifier.animatingNow) return;

            this.redrawParent();
            this.animateZoom();
        });
    }

    /**
     * 放大镜的排形按钮：按住节点时才出现，当前 N 档就列出 2x…N×2 的下一档。
     */
    magnifierButtons(): CanvasButton[] {
        if (!this.magnifier.anchor) return [];

        const buttons: CanvasButton[] = [];

        for (let level = 1; level <= this.magnifier.levelIndex + 1; level += 1) {
            if (level >= ZOOM_LEVELS.length) break;

            buttons.push({
                id: `zoom-${ZOOM_LEVELS[level]}x`,
                label: `${ZOOM_LEVELS[level]}x`,
                active: this.magnifier.levelIndex === level,
                onClick: () => {
                    // 只有往更高档跳才重新锚定；降档沿用放大时的中心
                    if (level > this.magnifier.levelIndex) {
                    }

                    this.magnifier.setIndex(level);
                    this.animateZoom();
                    this.redrawParent();
                },
            });
        }

        return buttons;
    }



    //#region 放置预览（和音符画布同一套：对象还不存在，只画准星）
    /**
     * 预览位置（画布坐标）。松手才真正 `placeNode()`。
     *
     * 为什么不是"先建一个再拖"：建完再拖等于每个位置都留下一个节点，
     * 用户既看不到落点也没法取消。
     */
    previewPoint: { x: number; y: number } | null = null;

    beginPreview(): void {
        if (!this.canvasPoint) return;

        this.previewPoint = { x: this.canvasPoint.x, y: this.canvasPoint.y };
    }

    movePreview(): void {
        if (!this.previewPoint || !this.canvasPoint) return;

        this.previewPoint = { x: this.canvasPoint.x, y: this.canvasPoint.y };
    }

    clearPreview(): void {
        this.previewPoint = null;
    }

    /**
     * 松手落子。基类只清预览（总览里没有"落子"的概念），
     * 曲线编辑器在 `EventSequenceEditor<VT>` 里覆盖成真的 `placeNode()`。
     */
    commitPreview(): void {
        this.clearPreview();
    }

    /** 画准星（十字 + 圆圈），提示"节点会落在这里" */
    drawPreviewMarker(): void {
        if (!this.previewPoint) return;

        const { context } = this;
        const { x, y } = this.previewPoint;

        context.save();
        context.globalAlpha = 0.85;
        context.strokeStyle = "#6CF";
        context.lineWidth = 2;

        context.beginPath();
        context.arc(x, y, 7, 0, Math.PI * 2);
        context.stroke();

        context.beginPath();
        context.moveTo(x - 14, y);
        context.lineTo(x + 14, y);
        context.moveTo(x, y - 14);
        context.lineTo(x, y + 14);
        context.stroke();

        context.restore();
    }
    //#endregion

    timeGridInterval: number;
    /** [-0.5, 0.5] */
    timeBasis: number = 0;

    /**
     * 序列的**第 0 拍**对应谱面的第几拍。
     *
     * 普通序列（判定线事件、BPM、特效序列本身）是全局时间，恒为 `0`。
     *
     * 视频的 `alpha` / `dim` 和特效的 uniform 是**局部时间**（0 = 该视频的 `time`
     * 或该特效段的 `startTime`）。从概览点进来时把那个基准时间记在这里：
     *
     * - `draw()` 内部用 `beats - timeOffset`，播放头和滚动才对得上
     * - 时间轴同时显示 local / global 两套拍数
     * - `scrollTimeBy` 发出去的 `timescroll` 要加回去，否则播放器会跳到错误位置
     */
    timeOffset: number = 0;

    /**
     * 画时间轴时用的基准（`local (global)` 里那个差值）。
     *
     * 和 `timeOffset` 分开是有原因的：
     *
     * - `timeOffset` 会被 `EventSequenceEditors.draw` 用来把全局 `beats`
     *   扣成局部坐标（`editor.draw(beats - timeOffset)`）
     * - `axisOffset` 只给 `drawCoordination` 画第二套数字
     *
     * 总览（`GeneralEventSequencesEditor`）不走那条扣减，只设 `axisOffset`。
     * 合成一个字段的话，总览会被扣两次，时间轴偏移一倍。
     */
    axisOffset: number = 0;

    /**
     * 时间轴**主刻度**用哪一侧的拍数。
     *
     * - `"local"`（默认）：`12` 是序列自身的拍数，括号里是谱面全局拍数
     * - `"global"`：反过来，粗线按**绝对拍**对齐（界面上是个开关）
     *
     * 只有 `timeOffset !== 0` 时才有区别；普通序列两套拍数相同，标一个就够。
     */
    axisPrimary: "local" | "global" = "local";

    timeGridColor = "rgb(120, 255, 170)";

    padding: number;

    active = false;

    /** 编辑器的逻辑宽高：按钮、字体和 clippingRect 都使用这个坐标系 */
    protected get logicalWidth(): number {
        return this.clippingRect[2];
    }

    protected get logicalHeight(): number {
        return this.clippingRect[3];
    }

    /**
     * 位图分辨率 / 逻辑分辨率；页面把 canvas.width 设为逻辑宽 × DPR 后为 DPR。
     */
    protected get pixelRatio(): number {
        return this.logicalWidth > 0 ? this.canvas.width / this.logicalWidth : 1;
    }

    /** 把 context 复位到逻辑屏幕坐标系 */
    protected setScreenTransform(context: CanvasRenderingContext2D = this.context): void {
        const ratio = this.pixelRatio;

        context.setTransform(ratio, 0, 0, ratio, 0, 0);
    }

    constructor(
        public readonly type: EventType | 255,

        public readonly canvas: HTMLCanvasElement,
        public clippingRect: LTWH,
        public readonly operationList: O.OperationList,
        public readonly parentEditorSet: EventSequenceEditors,
    ) {
        super();

        this.selectionManager = new SelectionManager();

        this.padding = 14;
        this.innerHeight = clippingRect[3] - this.padding * 2;
        this.innerWidth = clippingRect[2] - this.padding * 2;

        this.elementMatrix = identity.scale(
            this.canvas.clientWidth / this.canvas.width,
            this.canvas.clientHeight / this.canvas.height,
        );
        this.elementMatrixInverted = this.elementMatrix.invert();

        const resizeObserver = new ResizeObserver(() => {
            this.elementMatrix = identity.scale(
                this.canvas.clientWidth / this.canvas.width,
                this.canvas.clientHeight / this.canvas.height,
            );
            this.elementMatrixInverted = this.elementMatrix.invert();
        });
        resizeObserver.observe(this.canvas);

        this.context = this.canvas.getContext("2d");
        this.context.font = `${scaleFont(30, this.logicalWidth)}px Phigros`;

        this.timeSpan = 4;
        this.timeRatio = this.innerHeight / this.timeSpan;
        this.timeGridInterval = 1;
        this.initContext();

        // 滚轮监听**不在这里**：三个子编辑器共用同一张画布，各自挂一个会同时响应
        // （`stopPropagation` 拦不住同一元素上的其它监听器），于是滚一下跳好几倍、
        // 还会让没激活的那个也去 draw，报「序列不存在」。统一挂在外层，转发给激活的。

        // 下面有一堆监听器
        // #region

        this.mouseIn = false;
        this.canvas.addEventListener("mouseenter", () => {
            this.mouseIn = true;
        });
        this.canvas.addEventListener("mouseleave", () => {
            this.mouseIn = false;
        });
        // #endregion
    }
    override addEventListener<T extends keyof KPANodeEventMap>(
        type: T,
        listener: (event: KPANodeEventMap[T]) => void,
        options?: EventListenerOptions,
    ): void {
        super.addEventListener(type, listener, options);
    }

    updateMatrix() {
        const centerX = this.clippingRect[0] + this.clippingRect[2] / 2;
        const centerY = this.clippingRect[1] + this.clippingRect[3] / 2;
        this.setScreenTransform();
        this.context.translate(centerX, centerY);
        this.canvasMatrix = Matrix33.fromDOMMatrix(this.context.getTransform());
        this.canvasMatrixInverted = this.canvasMatrix.invert();
    }

    /**
     * 相对拍数 → 屏幕 y（相对 context 原点，向下为正）。
     *
     * 基类（含总览）只有时间维度、也没有放大镜，手算就够；需要缩放的数值子类
     * 会用矩阵覆盖这个方法 —— 网格才会跟着缩放和偏移走。
     */
    protected beatToY(relativeBeats: number): number {
        return -(
            relativeBeats * this.timeRatio -
            this.timeSpan * this.timeBasis * this.timeRatio
        );
    }

    abstract moveHandler(event: PointerEvent): void;
    abstract downHandler(event: PointerEvent): void;
    abstract upHandler(event: PointerEvent): void;

    initContext() {
        const centerX = this.clippingRect[0] + this.clippingRect[2] / 2;
        const centerY = this.clippingRect[1] + this.clippingRect[3] / 2;
        this.setScreenTransform();
        this.context.translate(centerX, centerY);
        // a c e
        // b d f
        this.context.strokeStyle = this.gridColor;
        this.context.fillStyle = "#333";
        this.context.lineWidth = 2;
    }
    /**
     * 滚轮 = 滑动时间（不是缩放）。一格约走可视范围的 1/10。
     *
     * 实际由外层 `EventSequenceEditors` 调用 —— 事件也从外层派发，
     * 否则子编辑器派的事件到不了页面（它们是各自独立的 EventTarget）。
     */
    wheelHandler(event: WheelEvent): boolean {
        if (event.ctrlKey) return false;

        event.preventDefault();
        event.stopPropagation();

        return true;
    }

    /**
     * 把视图时间推一段（负数 = 往前），并通知页面去 seek。
     *
     * 这里**不自己 draw**：外层 `EventSequenceEditors` 只画激活的那个编辑器，
     * 自己画会让没激活的分支也跑一遍（它可能还没有 target / sequence）。
     */
    scrollTimeBy(deltaBeats: number): void {
        // `easing` 序列不对轴音乐，见外层同名方法的说明
        if (this.type === EventType.easing) return;

        this.dispatchEvent(Object.assign(new Event("timescroll"), { deltaBeats }));
    }

    /**
     * 正中心淡淡的序列名。
     *
     * 放在**清屏之后、网格之前**：后画的网格和曲线会盖在上面，看起来像水印
     * 而不是遮挡物。用屏幕坐标画，缩放 / 平移不影响它的位置和大小。
     *
     * 抽成方法是因为 `NumericEventCurveEditor` **override 了 `drawCoordination`**
     * 却没复制这段 —— 数值序列（moveX / alpha / speed / bpm …）全看不见水印，
     * 而这些正是最常用的。
     *
     * 总览（`GeneralEventSequencesEditor`）**不要调**：它一屏里是好几条序列，
     * 写谁的名字都不对。
     */
    protected drawSequenceName(): void {
        const sequenceName = (this as unknown as { target?: { id?: string } })
            .target?.id;

        if (!sequenceName) return;

        const { context } = this;

        context.save();
        this.setScreenTransform(context);
        context.globalAlpha = 0.28;
        context.fillStyle = "#FFFFFF";
        context.font = `${scaleFont(26, this.logicalWidth)}px phigros`;
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillText(
            sequenceName,
            this.logicalWidth / 2,
            this.logicalHeight / 2,
        );
        context.restore();
    }

    drawCoordination(beats: number) {
        const [boundLeft, boundTop, boundWidth, boundHeight] =
            this.clippingRect;
        const { innerHeight, innerWidth } = this;
        const {
            timeGridInterval: timeGridSpan,
            timeRatio,
            context,
            timeBasis,
        } = this;

        const timeDivisor = this.parentEditorSet.timeDivisor;

        /*
         * 清屏 / 铺底色走**屏幕坐标**：放大时 context 原点被平移了
         * （见 `updateMatrix`），还按 `-boundWidth/2` 算会留下一圈残影。
         */
        context.save();
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.clearRect(0, 0, this.canvas.width, this.canvas.height);
        context.fillStyle = this.backgroundColor;
        context.fillRect(0, 0, this.canvas.width, this.canvas.height);
        context.restore();

        /*
         * 每次绘制都显式设字体：`canvas.width` 变化（窗口尺寸 / DPR 变化）会把
         * 2D context 的状态重置回默认 10px sans-serif，只靠构造函数设一次的话
         * resize 后主视图时间标签会缩得看不清。
         */
        const labelFontSize = Math.max(
            9,
            Math.round(scaleFont(30, this.logicalWidth)),
        );
        const labelFont = "Phigros, sans-serif";

        context.font = `${labelFontSize}px ${labelFont}`;
        context.textAlign = "left";

        // const beatCents = beats * 100
        // const middleValue = Math.round(-this.basis / this.valueRatio)
        // const basis = -medianOf(valueRange) / lengthOf(valueRange) * this.innerHeight;
        // 计算上下界
        // 画布上的状态文字（State / Beats / Selected …）已移到工具栏按钮里

        this.drawSequenceName();

        context.save();
        context.strokeStyle = this.timeGridColor;
        context.fillStyle = this.timeGridColor;

        context.lineWidth = 3;

        /*
         * 网格的纵向位置一律**过 `matrix`**，和节点同一套换算 —— 放大时
         * `matrix` 里带着缩放和偏移，网格跟着走就不会错位。
         */
        const anchor = this.magnifier?.zooming ? this.zoomAnchor : null;
        const center = anchor ? anchor.y : beats;

        /*
         * 遍历范围以 `center` 为**对称中心**取 `±timeSpan`。
         *
         * 之前按 `timeBasis` 偏（`(-0.5 + timeBasis)`）—— 那道偏移是给"未放大
         * 时 `beats` 在底部"用的；放大后 `center` 是视野正中，再套一层就只剩
         * 上半屏，表现为"下面缺几根时间线"。
         *
         * 非放大时 `center = beats`，多画半屏落在画布外，无害。
         */
        const stopBeats =
            Math.ceil((center + this.timeSpan) / timeGridSpan) * timeGridSpan;
        const startBeats =
            Math.ceil(
                (center - this.timeSpan) / timeGridSpan - 1,
            ) * timeGridSpan;

        /*
         * 相对化序列（uniform / 视频 alpha·dim）要同时显示两套拍数。
         *
         * **主刻度（括号外）一定是整数** —— 粗线就落在它上面；次刻度（括号里）
         * 可能是带分数。主刻度默认是 local（序列坐标系），切到 global 之后
         * 粗线按绝对拍对齐，带分数的就换成 local 那一侧。
         */
        const offset = this.axisOffset;
        const primaryIsGlobal = this.axisPrimary === "global" && offset !== 0;

        // 粗线起点：按主刻度对齐。global 模式下 local 坐标里第一条落在 -offset 处
        const origin = primaryIsGlobal ? -offset : 0;
        const firstLine =
            Math.ceil((startBeats - origin) / timeGridSpan) * timeGridSpan + origin;

        /*
         * 主标签和带分数标签共用 `middle` 基线，但整块要**压在线的上方**
         * （上移约 0.7 行）—— 直接用 `middle` 对齐线的 y 会被横线穿过。
         */
        context.textBaseline = "middle";

        for (let time = firstLine; time < stopBeats; time += timeGridSpan) {
            const y = this.beatToY(time - beats);

            // 横线铺满整块画布（`±innerWidth/2` 就是屏幕左右边缘）
            drawLine(context, innerWidth / 2, y, -innerWidth / 2, y);

            const primary = primaryIsGlobal ? time + offset : time;
            const secondary = primaryIsGlobal ? time : time + offset;
            const primaryText = String(primary);
            const labelX = -innerWidth / 2 + 10;
            const labelY = y - Math.round(labelFontSize * 0.72);

            context.fillText(primaryText, labelX, labelY);

            if (offset !== 0) {
                /*
                 * 次刻度包在括号里：`12 (48)`。
                 *
                 * 带分数时用 `drawBeatLabel` 画成**数学课本那种竖排**
                 * （整数 + 上下两行分数 + 横线），括号跟着一起走：
                 *
                 *     12 ( 100 + 1 )
                 *                —  ← 括号高度随分数走
                 *                3
                 *
                 * 分母用 kipphi 的 `numberToRatio` 而不是"按刻度步长取倒数"：
                 * 基准是 1/3 时用 1/4 的步长会被舍成 1/4。
                 */
                let cursor = labelX + context.measureText(primaryText).width + 5;

                context.fillText("(", cursor, labelY);
                cursor += context.measureText("(").width;

                const whole = Math.trunc(secondary);
                const [numerator, denominator] = numberToRatio(secondary - whole);

                cursor = drawBeatLabel(
                    context,
                    cursor,
                    labelY,
                    whole,
                    numerator,
                    denominator,
                    labelFontSize,
                    labelFont,
                );

                context.fillText(")", cursor + 1, labelY);
            }

            context.save();
            context.lineWidth = 1;
            for (let i = 1; i < timeDivisor; i++) {
                const minorY = this.beatToY(time + i / timeDivisor - beats);

                drawLine(
                    context,
                    innerWidth / 2,
                    minorY,
                    -innerWidth / 2,
                    minorY,
                );
            }
            context.restore();
        }
        context.restore();
        context.lineWidth = 3;

        // 基线：`beats` 那一拍所在的位置
        const baselineY = this.beatToY(0);

        drawLine(
            context,
            innerWidth / 2,
            baselineY,
            -innerWidth / 2,
            baselineY,
        );
        context.strokeStyle = this.gridColor;
    }
    draw(beats?: number) {
        beats = beats || this.lastBeats || 0;

        /*
         * 先写 `lastBeats` 再算矩阵：`updateMatrix` 的放大平移用的就是
         * `anchor.y - lastBeats`，晚一帧更新会让网格和节点差一帧。
         */
        this.lastBeats = beats;
        this.updateMatrix();

        const { context, selectionManager } = this;
        selectionManager.refresh();
        this.drawCoordination(beats);
    }

    /**
     * 让外层按**谱面全局拍数**重绘。
     *
     * 子编辑器拿到的 `beats` 已经扣过 `timeOffset`（局部时间），直接传回外层
     * 会被再扣一次 —— 非 0 基准的序列（uniform / 视频 alpha·dim）在按下节点
     * 或缩放时会整条时间轴漂移一个 `timeOffset`。
     */
    protected redrawParent(): void {
        this.parentEditorSet.draw(this.lastBeats + this.timeOffset);
    }

    protected notify(message: string) {
        this.parentEditorSet.notify(message);
    }
    // begin 以下朝生夕死，不配置不可读的状态。如果你觉得哪个应该是可读的，请提issue拷打杨哲思
    protected selectionManager: SelectionManager<any>;
    protected canvasPoint: Coordinate;
    // private pointedValue: number; 这个不能用，在子类里面才声明它

    /** 从f64（TC.toBeats(time)）到TimeT的映射 ECE暂时没这东西，NE才有
    private timeMap: Map<number, TimeT> = new Map();*/
    protected pointedTime: TimeT;
    protected drawn: boolean;

    protected canvasMatrix: Matrix33;
    protected canvasMatrixInverted: Matrix33;
    // end 朝生夕死

    // begin 这些也是内部使用，但是活得久（可能）
    /** 上次渲染时的拍数 */
    public lastBeats: number;
    protected mouseIn: boolean;

    /** 画布坐标系到元素坐标系的映射，大小改变自动更新 */
    protected elementMatrix: Matrix33;
    /** 元素坐标系到画布坐标系的映射，大小改变自动更新 */
    protected elementMatrixInverted: Matrix33;
    // end
}

import {
    DEFAULT_PALETTE,
    drawButton,
    drawIconWithCount,
    scaleFont,
    type ButtonPalette,
    type IconName,
} from "./ui";
import { ButtonManager, type CanvasButton } from "./buttonManager";
import {
    drawBeatLabel,
    formatGridValue,
    insetRect,
    Magnifier,
    splitBeats,
    ZOOM_LEVELS,
} from "./magnifier";

/** 总览里的层级 / line 按钮：沿用新样式，但选中态用**白底深字**而不是蓝底 */
const OVERVIEW_PALETTE: ButtonPalette = {
    ...DEFAULT_PALETTE,
    activeBackground: "#FFFFFF",
    activeForeground: "#111318",
};

export class GeneralEventSequencesEditor extends EventSequenceEditorBase {
    /**
     * 总览没有"模式"，但外层靠 `state === select` 决定按下空白是否进入拖动平移。
     * 一直保持 select，拖动才会滚时间轴。
     */
    state = EventCurveEditorState.select;

    /** 按下时的位置：松开时位移没超过阈值才算一次完整点击 */
    private pressStart: { x: number; y: number; coord: Coordinate } | null = null;

    layer: LayerID = "0";
    layerButtons: Path2D[] = [];
    /** `eff` 层右侧那排「看第几 line」的按钮（窗口最多 5 个） */
    effectLineButtons: Path2D[] = [];
    /** 上面那排下面的「+」，加一条新的特效序列 */
    effectAddButton: Path2D | null = null;
    /** 当前看的是 `chart.effects` 里的第几条 */
    effectLine = 0;

    /** `vdo` 层右侧那排视频按钮（两格宽，显示 id） */
    videoButtons: Path2D[] = [];
    /** 下面一排：「+」新增视频、「ⓘ」编辑当前视频 */
    videoAddButton: Path2D | null = null;
    videoInfoButton: Path2D | null = null;
    /** 当前看的是 `chart.videos` 里的第几条 */
    videoLine = 0;



    /** 右侧一屏放几个 line 按钮 */
    static readonly EFFECT_LINE_SLOTS = 5;

    /** 「+」按钮比普通行距再多空一点，避免贴住 / 被上面的线号按钮盖住 */
    static readonly EFFECT_ADD_GAP = 12;

    /**
     * 变量列一屏放几列。
     *
     * 特效率自己固定占最左一列，右边最多再放 6 个 uniform 变量；超出的翻页。
     * 列数无上限时屏幕一窄就挤成一堆，字都看不清。
     */
    static readonly EFFECT_VAR_SLOTS = 6;

    /** 变量列第几页（0 起） */
    effectVarPage = 0;

    /** 变量列总页数（`drawEffectVars` 每帧重算，点击判定要用） */
    effectVarPages = 1;

    /** 变量列翻页按钮：`[‹, ›]` */
    effectVarPageButtons: (Path2D | null)[] = [null, null];
    /** `vdo` 层右侧一屏放几个视频按钮 */
    static readonly VIDEO_SLOTS = 5;
    /** 两个特效段的时间差小于这个拍数就算「紧邻」，变量要错开列 */
    static readonly EFFECT_ADJACENT_BEATS = 1;

    constructor(
        canvas: HTMLCanvasElement,
        clippingRect: LTWH,
        operationList: O.OperationList,
        parent: EventSequenceEditors,
    ) {
        super(255, canvas, clippingRect, operationList, parent);
        this.targetLine = operationList.chart.judgeLines[0];
        const buttonAt = (x: number, y: number, width: number, height: number) => {
            const path = new Path2D();
            path.roundRect(x, y, width, height, 5);

            return path;
        };
        const button = (x: number, y: number) => buttonAt(x, y, 40, 40);
        const left = -0.475 * this.innerWidth;
        /*
         * 0 / 1 / 2 / 3 / ex / glb / eff / ezn / vdo —— **9 个**。
         *
         * 原来这里建 7 个 Path2D，但绘制那边画了 8 个（含 `ezn`）—— `ezn`
         * 按钮看得见点不到。这里按绘制数对齐。
         */
        for (let i = 0; i < 9; i++) {
            this.layerButtons.push(button(left, -0.475 * this.innerHeight + 45 * i));
        }
        // 右侧和左下第一个按钮同一行起，纵向一列
        const right = 0.475 * this.innerWidth - 40;
        for (let i = 0; i < GeneralEventSequencesEditor.EFFECT_LINE_SLOTS; i++) {
            this.effectLineButtons.push(button(right, -0.475 * this.innerHeight + 45 * i));
        }
        const effectLineCount = Math.min(
            GeneralEventSequencesEditor.EFFECT_LINE_SLOTS,
            this.operationList.chart.effects.length,
        );
        this.effectAddButton = button(
            right,
            -0.475 * this.innerHeight +
                45 * effectLineCount +
                GeneralEventSequencesEditor.EFFECT_ADD_GAP,
        );

        /*
         * 变量列翻页：底部右侧两个小方按钮（`‹` / `›`）。
         *
         * 放底部是因为上方被占满了 —— 左侧一列 layer 按钮、右侧一列 line 按钮，
         * 都从顶边往下排。`- 46` 是避开右边那列（宽 40）留一点缝。
         */
        const pageY = 0.475 * this.innerHeight - 46;
        const pageRight = 0.475 * this.innerWidth - 46;

        this.effectVarPageButtons = [button(pageRight - 44, pageY), button(pageRight, pageY)];

        /*
         * `vdo` 层：右侧一列**两格宽**的 id 按钮（id 比序号长，一格放不下），
         * 下面一排「+」新增、「ⓘ」编辑当前视频。
         */
        const videoWidth = (2 * this.innerWidth) / 7;
        const videoX = 0.475 * this.innerWidth - videoWidth;

        for (let i = 0; i < GeneralEventSequencesEditor.VIDEO_SLOTS; i++) {
            this.videoButtons.push(
                buttonAt(
                    videoX,
                    -0.475 * this.innerHeight + 45 * i,
                    videoWidth,
                    40,
                ),
            );
        }

        const videoNextY =
            -0.475 * this.innerHeight + 45 * GeneralEventSequencesEditor.VIDEO_SLOTS + 10;
        const halfWidth = videoWidth / 2;

        this.videoAddButton = buttonAt(videoX, videoNextY, halfWidth - 3, 40);
        this.videoInfoButton = buttonAt(
            videoX + halfWidth + 3,
            videoNextY,
            halfWidth - 3,
            40,
        );
    }
    override draw(beats: number) {
        beats = beats || this.lastBeats || 0;
        this.updateMatrix();
        const { context, selectionManager, innerWidth, innerHeight } = this;
        selectionManager.refresh();

        const layer = this.layer;

        /*
         * 时间轴的「序列基准」：只有 `vdo` 层能确定 —— 它只画**当前选中视频**的
         * alpha / dim，那两条的 0 拍都对应 `video.startBeats`，所以总览的时间轴
         * 也能像单序列编辑器那样标 `local (global)`。
         *
         * `eff` 层一屏画多条不同段（各有各的起点），基准不唯一，只能标 local。
         */
        const currentVideo = this.operationList.chart.videos[this.videoLine];

        this.axisOffset = layer === "vdo" ? (currentVideo?.startBeats ?? 0) : 0;

        /*
         * 时间轴要的是**局部**拍数，`drawSequence` 要的是**全局** —— 两者不一样。
         *
         * 单序列编辑器那条路，`EventSequenceEditors.draw` 已经提前扣过
         * （`editor.draw(beats - timeOffset)`）；总览不走那条，得自己扣。
         * 否则视频起点是 296 时，播放头停在 0 拍会显示 `0 (296)`，
         * 正确的应该是 `-296 (0)`。
         */
        this.drawCoordination(beats - this.axisOffset);
        context.save();
        context.textAlign = "center";
        context.font = `${scaleFont(20, this.logicalWidth)}px Phigros`;
        const startBeats = beats - this.timeSpan * (0.5 + this.timeBasis);
        const endBeats = beats + this.timeSpan * (0.5 + this.timeBasis);

        const unit = this.innerWidth / 7;

        if (layer === "eff") {
            this.drawEffectVars(beats, startBeats, endBeats);
        } else if (layer === "ezn") {
            /*
             * 所有模板缓动各画一条，纵向均匀铺开。
             *
             * 它们不属于任何判定线（`TemplateEasing.eventNodeSequence` 是
             * 独立序列），所以 `setTarget` 那边不做层切换，只在这里画。
             */
            const easings = [
                ...this.operationList.chart.templateEasingLib.easings.values(),
            ];
            const step = Math.min(
                unit,
                this.innerWidth / Math.max(easings.length + 1, 2),
            );

            easings.forEach((template, index) => {
                this.drawSequence(
                    beats,
                    startBeats,
                    endBeats,
                    "easing",
                    template.eventNodeSequence,
                    (index - (easings.length - 1) / 2) * step,
                );
            });
        } else if (layer === "ex") {
            this.drawSequence(
                beats,
                startBeats,
                endBeats,
                "scaleX",
                this.targetLine.extendedLayer.scaleX,
                -2 * unit,
            );
            this.drawSequence(
                beats,
                startBeats,
                endBeats,
                "scaleY",
                this.targetLine.extendedLayer.scaleY,
                -1 * unit,
            );
            this.drawSequence(
                beats,
                startBeats,
                endBeats,
                "color",
                this.targetLine.extendedLayer.color,
                0 * unit,
            );
            this.drawSequence(
                beats,
                startBeats,
                endBeats,
                "text",
                this.targetLine.extendedLayer.text,
                1 * unit,
            );
        } else if (layer == "glb") {
            /*
             * 只剩 BPM。
             *
             * 原来这里还并排画了 `video` / `videoAlpha` / `videoDim` 三条，用的是
             * kipphi 2.x 的谱面级 `chart.video`（阶梯序列）。3.0 换成
             * `chart.videos: BgVideo[]` 之后：属性已经不存在，语义也变了（每个视频
             * 从自己的 `time` 播到媒体时长结束）。视频整体挪到 `vdo` 层。
             */
            this.drawSequence(
                beats,
                startBeats,
                endBeats,
                "bpm",
                this.operationList.chart.timeCalculator.bpmSequence,
                0,
            );
        } else if (layer == "vdo") {
            this.drawVideoVars(beats, startBeats, endBeats);
        } else {
            if (!this.targetLine.eventLayers[layer]) {
                return;
            }
            this.drawSequence(
                beats,
                startBeats,
                endBeats,
                "moveX",
                this.targetLine.eventLayers[layer].moveX,
                -2 * unit,
            );
            this.drawSequence(
                beats,
                startBeats,
                endBeats,
                "moveY",
                this.targetLine.eventLayers[layer].moveY,
                -1 * unit,
            );
            this.drawSequence(
                beats,
                startBeats,
                endBeats,
                "rotate",
                this.targetLine.eventLayers[layer].rotate,
                0 * unit,
            );
            this.drawSequence(
                beats,
                startBeats,
                endBeats,
                "alpha",
                this.targetLine.eventLayers[layer].alpha,
                1 * unit,
            );
            this.drawSequence(
                beats,
                startBeats,
                endBeats,
                "speed",
                this.targetLine.speedSequence,
                3 * unit,
            );
        }

        const createButton = (i: number, text: string) => {
            // 命中仍走原来的 Path2D（isPointInPath），这里只换外观
            const x = -0.475 * this.innerWidth;
            const y = -0.475 * this.innerHeight + 45 * i;

            drawButton(
                context,
                {
                    id: text,
                    spec: { id: text, label: text, active: text === this.layer },
                    x,
                    y,
                    width: 40,
                    height: 40,
                },
                OVERVIEW_PALETTE,
                { radius: 6, fontSize: 16 },
            );
        };
        createButton(0, "0");
        createButton(1, "1");
        createButton(2, "2");
        createButton(3, "3");
        createButton(4, "ex");
        createButton(5, "glb");
        createButton(6, "eff");
        createButton(7, "ezn");
        createButton(8, "vdo");

        context.restore();
        this.lastBeats = beats;
    }
    /** 右侧 line 按钮这一屏要显示哪一段（当前项尽量居中，到两端贴边） */
    private effectLineWindow() {
        const total = this.operationList.chart.effects.length;
        const slots = GeneralEventSequencesEditor.EFFECT_LINE_SLOTS;
        const size = Math.min(slots, total);
        const first = Math.max(
            0,
            Math.min(this.effectLine - Math.floor(slots / 2), total - size),
        );

        return { first, size };
    }

    /**
     * `eff` 层：右侧选「看第几 line」，中间画这条序列用到的所有动画变量
     *
     * 概览里一律只读。
     */
    private drawEffectVars(
        beats: number,
        startBeats: number,
        endBeats: number,
    ) {
        const { context, innerWidth, innerHeight } = this;
        const chart = this.operationList.chart;
        const { first, size } = this.effectLineWindow();

        // 右侧那一列，坐标和左边那列镜像
        context.textAlign = "center";
        context.textBaseline = "top";
        context.font = `${scaleFont(20, this.logicalWidth)}px Phigros`;
        for (let i = 0; i < size; i++) {
            const path = this.effectLineButtons[i];
            if (!path) continue;

            const label = `${first + i}`;

            drawButton(
                context,
                {
                    id: label,
                    spec: { id: label, label, active: first + i === this.effectLine },
                    x: 0.475 * innerWidth - 40,
                    y: -0.475 * innerHeight + 45 * i,
                    width: 40,
                    height: 40,
                },
                OVERVIEW_PALETTE,
                { radius: 6, fontSize: 16 },
            );
        }
        if (this.effectAddButton) {
            const addX = 0.475 * innerWidth - 40;
            const addY =
                -0.475 * innerHeight +
                45 * size +
                GeneralEventSequencesEditor.EFFECT_ADD_GAP;

            /*
             * 「+」的位置跟着实际显示的 line 按钮数量走，命中路径必须一起更新
             * —— 以前路径固定在第五行，少于 5 条时按钮画在上面却点不到。
             */
            const addPath = new Path2D();
            addPath.roundRect(addX, addY, 40, 40, 5);
            this.effectAddButton = addPath;

            drawButton(
                context,
                {
                    id: "add",
                    spec: { id: "add", label: "+" },
                    x: addX,
                    y: addY,
                    width: 40,
                    height: 40,
                },
                OVERVIEW_PALETTE,
                { radius: 6, fontSize: 16 },
            );
        }

        const sequence = chart.effects[this.effectLine];
        if (!sequence) return;

        // 只画视口内的段：视口外的段落连名字都会挤到顶上
        const inView = (start: number, end: number) =>
            end >= startBeats && start <= endBeats;

        // 这条 line 里所有特效段的 uniform：名字 + 段的起止 + 子序列
        type EffectVarEntry =
            | {
                  name: string;
                  start: number;
                  end: number;
                  sequence: EventNodeSequence<EventValueESType>;
                  missing?: false;
              }
            | {
                  name: string;
                  start: number;
                  end: number;
                  sequence: null;
                  missing: true;
                  node: EffectStartNode;
                  defaultValue: ShaderUniformValue;
              };
        const entries: EffectVarEntry[] = [];
        for (const node of sequence.effects()) {
            const start = TC.toBeats(node.time);
            const endNode = node.next;
            const end =
                endNode.type === NodeType.TAIL
                    ? Infinity
                    : TC.toBeats(endNode.time);
            if (!inView(start, end)) continue;
            for (const [name, sub] of node.vars) {
                entries.push({ name, start, end, sequence: sub });
            }

            // 着色器声明了、但这个特效段还没建序列的 uniform
            const uniforms = this.parentEditorSet.getShaderUniforms(node.value);
            if (uniforms) {
                for (const uniform of uniforms) {
                    if (node.vars.has(uniform.name)) continue;
                    entries.push({
                        name: uniform.name,
                        start,
                        end,
                        sequence: null,
                        missing: true,
                        node,
                        defaultValue: uniform.defaultValue,
                    });
                }
            }
        }
        entries.sort((a, b) => a.start - b.start);

        // 分列：一列能被不同时间复用，但时间上紧邻的要错开
        const columnEnds: number[] = [];
        const placed: { entry: (typeof entries)[number]; column: number }[] = [];
        for (const entry of entries) {
            let column = columnEnds.findIndex(
                (end) =>
                    end + GeneralEventSequencesEditor.EFFECT_ADJACENT_BEATS <=
                    entry.start,
            );
            if (column < 0) {
                column = columnEnds.length;
                columnEnds.push(entry.end);
            } else {
                columnEnds[column] = entry.end;
            }
            placed.push({ entry, column });
        }

        /*
         * 分页：最左一列固定是特效序列本身，右边每次最多 6 个变量列。
         *
         * 原来是「按实际需要无限长」—— 变量一多 `slot` 被压到几个像素，
         * 名字和曲线全糊在一起。现在超出就翻页，只画当前页那几列。
         */
        const varColumns = columnEnds.length;
        const slots = GeneralEventSequencesEditor.EFFECT_VAR_SLOTS;
        const pages = Math.max(1, Math.ceil(varColumns / slots));

        this.effectVarPages = pages;

        // 变量变少（切了别的特效段）时页码可能越界，夹回来
        if (this.effectVarPage > pages - 1) this.effectVarPage = pages - 1;

        const firstColumn = this.effectVarPage * slots;
        const lastColumn = Math.min(firstColumn + slots, varColumns);
        const visible = Math.max(0, lastColumn - firstColumn);

        // 总列位 = 特效率 1 列 + 当前页的变量列
        const columns = visible + 1;
        const left = -0.475 * innerWidth + 52;
        const right = 0.475 * innerWidth - 52;
        const slot = (right - left) / columns;
        const width = Math.max(slot - this.padding, 6);

        // 点条带进详情：特效序列走文本编辑器，uniform 变量走数值编辑器
        this.drawSequence(
            beats,
            startBeats,
            endBeats,
            "fx",
            sequence,
            left + slot / 2,
            {
                width,
                onSelect: () =>
                    this.parentEditorSet.changeEffectActively(sequence, "shader"),
            },
        );

        for (const { entry, column } of placed) {
            // 只画当前页的列，页外的跳过（但仍然留在 `placed` 里，翻回来还在）
            if (column < firstColumn || column >= lastColumn) continue;

            const offset = left + slot * (column - firstColumn + 1.5);

            if (entry.missing) {
                this.drawMissingEffectVar(
                    beats,
                    startBeats,
                    endBeats,
                    entry,
                    offset,
                    width,
                );
                continue;
            }

            this.drawSequence(
                beats,
                startBeats,
                endBeats,
                entry.name,
                entry.sequence,
                offset,
                {
                    width,
                    /*
                     * `clip` / `labelAt` 用**序列坐标系**，`timeOffset` 说明这个
                     * 序列的 0 拍落在谱面第几拍。
                     *
                     * uniform 序列存的是局部时间（0 = 该特效段的 `startTime`），
                     * 原来这里直接传全局的 `entry.start` / `entry.end`，两者
                     * 坐标系不同 —— 段起点不为 0 时整条会错位。
                     */
                    clip: [0, entry.end - entry.start],
                    timeOffset: entry.start,
                    labelAt: entry.end - entry.start,
                    onSelect: () =>
                        this.parentEditorSet.changeEffectActively(
                            entry.sequence,
                            "var",
                            entry.start,
                        ),
                },
            );
        }

        this.drawEffectVarPager(pages);
    }

    /**
     * 画一列「着色器有、但还没创建序列」的 uniform：虚线框 + 名字 + 创建按钮。
     *
     * 点整列都算点创建按钮，创建出来的常量取着色器 `// %默认值%` 里的值。
     */
    private drawMissingEffectVar(
        beats: number,
        startBeats: number,
        endBeats: number,
        entry: {
            name: string;
            start: number;
            end: number;
            node: EffectStartNode;
            defaultValue: ShaderUniformValue;
        },
        offset: number,
        width: number,
    ) {
        const { context, innerHeight } = this;
        const timeRatio = this.timeRatio;
        const yZero = innerHeight * this.timeBasis;
        const segStart = Math.max(entry.start, startBeats);
        const segEnd = Math.min(entry.end, endBeats);
        const startY = (segStart - beats) * timeRatio - yZero;
        const endY = (segEnd - beats) * timeRatio - yZero;
        const top = -endY;
        const height = Math.max(0, endY - startY);

        context.save();
        if (segEnd >= segStart && height > 0) {
            context.strokeStyle = "#F5C26B";
            context.globalAlpha = 0.55;
            context.lineWidth = 2;
            context.setLineDash([6, 4]);
            context.strokeRect(offset - width / 2, top, width, height);
        }
        context.restore();

        // 名字和普通变量列一样放在段末尾；段末尾在窗口外就贴顶
        const labelInside =
            entry.end !== Infinity &&
            entry.end >= startBeats &&
            entry.end <= endBeats;
        const labelY = labelInside
            ? -((entry.end - beats) * timeRatio - yZero)
            : -innerHeight / 2;
        context.fillStyle = "#F5C26B";
        context.textBaseline = "top";
        const labelDrop = Math.round(scaleFont(20, this.logicalWidth) * 0.9);
        context.fillText(entry.name, offset, labelY + labelDrop);

        // 可见段中间放「+」按钮，夹在画布上下边之内
        const buttonSize = Math.min(36, Math.max(22, width - 8));
        const middleTime = (segStart + segEnd) / 2;
        const rawY = -(middleTime - beats) * timeRatio + yZero;
        const buttonY = Math.max(
            -innerHeight / 2 + buttonSize / 2 + 4,
            Math.min(innerHeight / 2 - buttonSize / 2 - 4, rawY),
        );

        drawButton(
            context,
            {
                id: `create-uniform-${entry.name}`,
                spec: { id: `create-uniform-${entry.name}`, label: "+" },
                x: offset - buttonSize / 2,
                y: buttonY - buttonSize / 2,
                width: buttonSize,
                height: buttonSize,
            },
            OVERVIEW_PALETTE,
            { radius: 6, fontSize: 16 },
        );

        this.selectionManager.add({
            target: () =>
                this.createEffectVar(
                    entry.node,
                    entry.name,
                    entry.defaultValue,
                ),
            left: offset - width / 2,
            top: -innerHeight / 2,
            width,
            height: innerHeight,
            priority: 0,
        });
    }

    /** 给特效段补一个 uniform 序列（常量取着色器默认值） */
    private createEffectVar(
        node: EffectStartNode,
        name: string,
        defaultValue: ShaderUniformValue,
    ) {
        const chart = this.operationList.chart;

        this.operationList.tryDo(
            () =>
                new O.EffectVarChangeOperation(
                    chart,
                    node,
                    name,
                    defaultValue as any,
                ),
        );

        this.draw(this.lastBeats);
    }

    /**
     * 变量列的翻页控件：底部 `‹ 2/3 ›`。
     *
     * 只有一页时不画 —— 没内容可翻，留着反而占地方。
     */
    private drawEffectVarPager(pages: number) {
        if (pages <= 1) return;

        const { context, innerWidth, innerHeight } = this;

        // 页码靠右，两个按钮在它右边
        context.save();
        context.textAlign = "right";
        context.textBaseline = "middle";
        context.font = `${scaleFont(16, this.logicalWidth)}px Phigros`;
        context.fillStyle = this.timeGridColor;
        context.fillText(
            `${this.effectVarPage + 1}/${pages}`,
            0.475 * innerWidth - 100,
            0.475 * innerHeight - 26,
        );
        context.restore();

        const labels = ["‹", "›"];
        const pageRight = 0.475 * innerWidth - 46;

        for (let i = 0; i < labels.length; i++) {
            if (!this.effectVarPageButtons[i]) continue;

            drawButton(
                context,
                {
                    id: `var-page-${i}`,
                    spec: { id: `var-page-${i}`, label: labels[i] },
                    // `i === 0` 在左、`i === 1` 在右
                    x: pageRight - 44 * (1 - i),
                    y: 0.475 * innerHeight - 46,
                    width: 40,
                    height: 40,
                },
                OVERVIEW_PALETTE,
                { radius: 6, fontSize: 16 },
            );
        }
    }

    /** 加一条新的空特效序列（右侧那个「+」） */
    private addEffectSequence() {
        const chart = this.operationList.chart;
        const sequence = EffectNodeSequence.newEffectSeq(
            chart.effectiveBeats,
            chart.effects.length,
        );
        this.effectLine = chart.addEffectSequence(sequence);
        this.draw(this.lastBeats);
    }

    /** `vdo` 层右侧一屏要显示哪一段视频（当前项尽量居中，到两端贴边） */
    private videoWindow() {
        const total = this.operationList.chart.videos.length;
        const slots = GeneralEventSequencesEditor.VIDEO_SLOTS;
        const size = Math.min(slots, total);

        // 删掉视频之后下标可能越界，先夹一下
        if (this.videoLine >= total) this.videoLine = Math.max(0, total - 1);

        const first = Math.max(
            0,
            Math.min(this.videoLine - Math.floor(slots / 2), total - size),
        );

        return { first, size };
    }

    /**
     * `vdo` 层：右侧选「看哪条视频」（按钮上就是 id），中间画它的 `alpha` / `dim`。
     *
     * 两条都是**视频局部时间**的序列（0 = 该视频的 `time`），所以 `drawSequence`
     * 必须带 `timeOffset: video.startBeats` —— 否则整条会错位到 0 附近。
     *
     * 概览里只读：点条带才切到对应的序列编辑器。
     */
    private drawVideoVars(
        beats: number,
        startBeats: number,
        endBeats: number,
    ) {
        const { context, innerWidth, innerHeight } = this;
        const videos = this.operationList.chart.videos;
        const { first, size } = this.videoWindow();

        const videoWidth = (2 * innerWidth) / 7;
        const videoX = 0.475 * innerWidth - videoWidth;

        const currentVideo = videos[this.videoLine];

        // 视频起点：虚线横贯，看得出"从哪一拍开始"；先画，别盖在按钮上面
        if (currentVideo) {
            const startY =
                -((currentVideo.startBeats - beats) * this.timeRatio -
                    innerHeight * this.timeBasis);

            if (startY > -innerHeight / 2 && startY < innerHeight / 2) {
                context.save();
                context.strokeStyle = "#888";
                context.lineWidth = 2;
                context.setLineDash([6, 4]);
                drawLine(context, -innerWidth / 2, startY, innerWidth / 2, startY);
                context.restore();
            }
        }

        context.textAlign = "center";
        context.textBaseline = "middle";

        for (let i = 0; i < size; i++) {
            const video = videos[first + i];
            if (!video) continue;

            /*
             * 两格宽约等于 170px。id 长了就减字号 —— **不要省略号**：
             * id 是区分相邻视频的唯一手段，截断之后两条看起来一样。
             */
            const label = video.id;
            const fontSize = Math.max(
                7,
                Math.min(
                    13,
                    Math.floor((videoWidth - 10) / Math.max(label.length * 0.6, 1)),
                ),
            );

            drawButton(
                context,
                {
                    id: label,
                    spec: {
                        id: label,
                        label,
                        active: first + i === this.videoLine,
                    },
                    x: videoX,
                    y: -0.475 * innerHeight + 45 * i,
                    width: videoWidth,
                    height: 40,
                },
                OVERVIEW_PALETTE,
                { radius: 6, fontSize },
            );
        }

        const halfWidth = videoWidth / 2;
        /*
         * `+` / `ⓘ` 固定排在 5 个槽位下面再往下 10px：视频少的时候
         * 紧跟列表会太靠上，和切线 / 顶部区域撞在一起。
         */
        const nextY =
            -0.475 * innerHeight
            + 45 * GeneralEventSequencesEditor.VIDEO_SLOTS
            + 10;

        /*
         * `+` / `ⓘ` 固定排在 5 个槽位下面；命中路径每次绘制按同一坐标重建，
         * 不依赖构造时写死的位置。
         */
        const videoButtonPath = (x: number, y: number, width: number, height: number) => {
            const path = new Path2D();
            path.roundRect(x, y, width, height, 5);

            return path;
        };

        this.videoAddButton = videoButtonPath(videoX, nextY, halfWidth - 3, 40);
        this.videoInfoButton = videoButtonPath(
            videoX + halfWidth + 3,
            nextY,
            halfWidth - 3,
            40,
        );

        if (this.videoAddButton) {
            drawButton(
                context,
                {
                    id: "video-add",
                    spec: { id: "video-add", label: "+" },
                    x: videoX,
                    y: nextY,
                    width: halfWidth - 3,
                    height: 40,
                },
                OVERVIEW_PALETTE,
                { radius: 6, fontSize: 18 },
            );
        }

        if (this.videoInfoButton) {
            drawButton(
                context,
                {
                    id: "video-info",
                    spec: { id: "video-info", label: "ⓘ" },
                    x: videoX + halfWidth + 3,
                    y: nextY,
                    width: halfWidth - 3,
                    height: 40,
                },
                OVERVIEW_PALETTE,
                { radius: 6, fontSize: 16 },
            );
        }

        const video = videos[this.videoLine];
        if (!video) return;

        const unit = innerWidth / 7;
        const channels = [
            ["alpha", video.alpha],
            ["dim", video.dim],
        ] as const;

        channels.forEach(([channel, sequence], index) => {
            // 没有序列的通道画一条空条带，提示"这里可以加"
            this.drawSequence(
                beats,
                startBeats,
                endBeats,
                channel,
                sequence as EventNodeSequence<any>,
                (index - 0.5) * unit,
                {
                    width: unit - this.padding,
                    clip: [0, Infinity],
                    timeOffset: video.startBeats,
                    onSelect: () =>
                        this.parentEditorSet.changeVideoActively(video, channel),
                },
            );
        });
    }

    /**
     * 画一条事件序列的概览条
     *
     * `startBeats` / `endBeats` 是**可视窗口**（时间编辑器现在显示的那一段），全局拍数。
     * `options.clip` 是这条序列**自己的时间范围**，用**序列坐标系**（第 0 拍 = 序列开头）——
     * 两回事：窗口决定画布怎么映射时间，clip 决定这条序列在时间上占哪一段。
     */
    drawSequence(
        beats: number,
        startBeats: number,
        endBeats: number,
        type: string,
        sequence: EventNodeSequence<any>,
        offset: number,
        options: {
            /**
             * 序列自己的时间范围，**序列坐标系**（`0` = 序列开头）。
             *
             * 和 `timeOffset` 配合：`clip` 说"序列自身占 0..10 拍"，
             * `timeOffset` 说"那个 0 对应谱面第 100 拍"。
             */
            clip?: [number, number];
            /**
             * 序列的 0 拍对应的**全局拍数**。
             *
             * `alpha` / `dim` / uniform 这些序列存的是**局部时间**（0 = 视频 `time`
             * 或特效段起点），而画布的时间轴是全局拍数。不传这个，整条会错位到 0 附近。
             */
            timeOffset?: number;
            /** 名字画在哪个拍数处（序列坐标系）；落在窗口外则照旧画在顶上 */
            labelAt?: number;
            /** 条带宽度，缺省是 `innerWidth / 7 - padding` */
            width?: number;
            /** 要不要登记成可点选的条带（点了会切到对应编辑器），默认要 */
            selectable?: boolean;
            /** 点了做什么。给了就用它，否则按类型名切到对应编辑器 */
            onSelect?: () => void;
        } = {},
    ) {
        const sequenceWidth = options.width ?? this.innerWidth / 7 - this.padding;
        const context = this.context;
        const timeRatio = this.timeRatio;
        const yZero = this.innerHeight * this.timeBasis;
        const selectionManager = this.selectionManager;
        const base = options.timeOffset ?? 0;
        // 可视窗口换算到序列坐标系，再和序列自己的范围取交集
        const from = Math.max(startBeats - base, options.clip?.[0] ?? -Infinity);
        const to = Math.min(endBeats - base, options.clip?.[1] ?? Infinity);

        const eq = (a: EventValueESType, b: EventValueESType) => {
            if (Array.isArray(a)) {
                return (
                    Array.isArray(b) &&
                    a.length === b.length &&
                    a.every((v, i) => v === b[i])
                );
            } else {
                return a === b;
            }
        };
        const display = (v: EventValueESType) => {
            if (Array.isArray(v)) {
                return (
                    "#" + rgb2hex(v).toString(16).toUpperCase().padStart(6, "0")
                );
            }

            if (typeof v === "number") {
                if (!Number.isFinite(v)) return String(v);

                const text = v.toString();
                const dot = text.indexOf(".");

                // 超过 4 位小数时只保留 4 位（去掉多余的尾随 0）
                if (dot >= 0 && text.length - dot - 1 > 4) {
                    return String(Number(v.toFixed(4)));
                }

                return text;
            }

            return v.toString();
        };

        if (sequence && from <= to) {
            // 从「窗口和序列范围」的交集里开始找
            let startNode = sequence.getNodeAt(from);
            while (true) {
                const endNode = startNode.next;
                const nodeBeats = TC.toBeats(startNode.time);
                if (nodeBeats > to) {
                    break;
                }

                // 段的时间范围 = 节点区间 ∩ 序列范围
                const segStart = Math.max(nodeBeats, from);
                const rawEnd =
                    endNode.type === NodeType.TAIL
                        ? to
                        : TC.toBeats(endNode.time);
                const segEnd = Math.min(rawEnd, to);
                // `segStart` / `segEnd` 是序列坐标系，`+ base` 换算回全局再映射到屏幕
                const startY = (segStart + base - beats) * timeRatio - yZero;
                const endY = (segEnd + base - beats) * timeRatio - yZero;

                /*
                 * 两个值标签都**夹在画布可见范围内**，但只对**和可见区相交**的段生效。
                 *
                 * 1) 为什么不用 `nodeBeats < from`：`from` / `to` 是按
                 *    `timeSpan * (0.5 + timeBasis)` 算出来的**数据窗口**，比真正可见的
                 *    范围（`timeSpan * (0.5 - timeBasis)`）两边各多出
                 *    `timeSpan * timeBasis`。`timeBasis` 非 0 时段头要滚出可见区一整个
                 *    span 左右条件才成立 —— 表现是「超出去了好多之后才开始显示」。
                 *
                 * 2) 为什么还要判相交：同一序列里可能有好几段**整体在画布下方**，
                 *    如果都做夹取，它们的开始值会全部停在底边同一个位置叠成一坨。
                 *    一条都看不见的段，本来就不该画标签。
                 */
                const viewTop = -this.innerHeight / 2;
                const viewBottom = this.innerHeight / 2;
                // 段占据 y ∈ [-endY, -startY]（时间向上递增，end 在上）
                const segAboveView = -startY < viewTop;
                const segBelowView = -endY > viewBottom;
                const segInView = !segAboveView && !segBelowView;

                const startLabelY = Math.min(-startY, viewBottom);
                const endLabelY = Math.max(-endY, viewTop);

                if (endNode.type === NodeType.TAIL) {
                    if (segInView) {
                        context.fillStyle = "#3467";
                        context.fillRect(
                            offset - sequenceWidth / 2,
                            -endY,
                            sequenceWidth,
                            Math.max(endY - startY, 0),
                        );
                        context.fillStyle = "#DDD";
                        context.textBaseline = "bottom";
                        context.fillText(
                            display(startNode.value),
                            offset,
                            startLabelY,
                        );
                    }
                    break;
                }

                if (segInView) {
                    if (eq(startNode.value, endNode.value)) {
                        context.fillStyle = "#34A7";
                    } else {
                        const gradient = context.createLinearGradient(
                            0,
                            -startY,
                            0,
                            -endY,
                        );
                        gradient.addColorStop(1, "#F427");
                        gradient.addColorStop(0, "#6CF7");
                        context.fillStyle = gradient;
                    }
                    context.fillRect(
                        offset - sequenceWidth / 2,
                        -endY,
                        sequenceWidth,
                        endY - startY,
                    );

                    context.fillStyle = "#DDD";
                    // 开始值向上长、结束值向下长，各自贴在自己的端上（跑出去就停在边沿）
                    context.textBaseline = "bottom";
                    context.fillText(display(startNode.value), offset, startLabelY);
                    context.textBaseline = "top";
                    context.fillText(display(endNode.value), offset, endLabelY);
                }

                startNode = endNode.next;
            }
        }
        // 名字：默认在顶上；给了 labelAt 且落在窗口里，就画在那个时间点（特效结束点）
        const labelInside =
            options.labelAt !== undefined &&
            options.labelAt >= from &&
            options.labelAt <= to;
        const labelY = labelInside
            ? -((options.labelAt! + base - beats) * timeRatio - yZero)
            : -this.innerHeight / 2;

        context.fillStyle = "#DDD";
        context.textBaseline = "top";

        // 往下让半行：`labelY` 正好压在"事件末尾值"那一行的基线上，两串数字会叠一起
        const labelDrop = Math.round(scaleFont(20, this.logicalWidth) * 0.9);

        context.fillText(type, offset, labelY + labelDrop);
        if (options.selectable !== false) {
            selectionManager.add({
                target: options.onSelect ?? type,
                left: offset - sequenceWidth / 2,
                top: -this.innerHeight / 2,
                width: sequenceWidth,
                height: innerHeight,
                priority: 0,
            });
        }
    }
    override moveHandler(event: PointerEvent) {
        const canvasCoord = (this.canvasPoint = getCanvasCoordFromEvent(
            event,
            this.canvas,
            this.elementMatrixInverted,
            this.canvasMatrixInverted,
        ));
    }
    override upHandler(event: PointerEvent): void {
        const press = this.pressStart;
        this.pressStart = null;
        if (!press) return;

        const canvasCoord = (this.canvasPoint = getCanvasCoordFromEvent(
            event,
            this.canvas,
            this.elementMatrixInverted,
            this.canvasMatrixInverted,
        ));

        // 拖动是滚时间轴，只有位移很小的完整点击才进入序列 / 切层
        if (Math.hypot(canvasCoord.x - press.x, canvasCoord.y - press.y) >= 6) {
            return;
        }

        this.activateAt(press.coord);
    }
    override downHandler(event: PointerEvent): void {
        const canvasCoord = (this.canvasPoint = getCanvasCoordFromEvent(
            event,
            this.canvas,
            this.elementMatrixInverted,
            this.canvasMatrixInverted,
        ));
        this.pressStart = { x: canvasCoord.x, y: canvasCoord.y, coord: canvasCoord };
    }
    /** 真正处理一次点击：命中浮层按钮或序列条带 */
    private activateAt(canvasCoord: Coordinate): void {
        const context = this.context;
        /*
         * 先判浮层按钮，再判序列条带。
         *
         * 条带登记给 `selectionManager` 的命中区是**整个高度**，而层名 / line /
         * 翻页 / 「+」都画在条带上面。顺序反过来时点「‹」会先命中右边那条序列
         * —— 想左翻页，结果进了最右边的动画变量。
         */
        const selectionManager = this.selectionManager;
        const selection = this.hitsOverlayButton(canvasCoord)
            ? null
            : selectionManager.click(canvasCoord.x, canvasCoord.y);
        if (selection) {
            // eff 层登记的是回调，别的层登记的是类型名
            if (typeof selection.target === "function") selection.target();
            else this.parentEditorSet.changeTypeActively(selection.target);
        }
        /*
         * 必须和 `layerButtons` 的数量、顺序一致（9 个）。
         *
         * 之前这里只有 7 项，`ezn` 的按钮画出来了却点不到 —— 循环走不到第 9 项。
         */
        const layerMapping = [
            "0",
            "1",
            "2",
            "3",
            "ex",
            "glb",
            "eff",
            "ezn",
            "vdo",
        ] as const;
        context.save();
        context.resetTransform();
        for (let i = 0; i < layerMapping.length; i++) {
            const path = this.layerButtons[i];
            if (context.isPointInPath(path, canvasCoord.x, canvasCoord.y)) {
                const layer = layerMapping[i];
                if (layer !== this.layer) {
                    this.parentEditorSet.changeLayerActively(layer);
                }
            }
        }
        if (this.layer === "eff") {
            const { first, size } = this.effectLineWindow();
            for (let i = 0; i < size; i++) {
                const path = this.effectLineButtons[i];
                if (!path) continue;
                if (context.isPointInPath(path, canvasCoord.x, canvasCoord.y)) {
                    this.effectLine = first + i;
                    this.draw(this.lastBeats);
                }
            }
            if (
                this.effectAddButton &&
                context.isPointInPath(
                    this.effectAddButton,
                    canvasCoord.x,
                    canvasCoord.y,
                )
            ) {
                this.addEffectSequence();
            }

            // 变量列翻页：`[‹, ›]`
            for (let i = 0; i < this.effectVarPageButtons.length; i++) {
                const path = this.effectVarPageButtons[i];

                if (!path) continue;
                if (!context.isPointInPath(path, canvasCoord.x, canvasCoord.y)) {
                    continue;
                }

                const next = Math.max(
                    0,
                    Math.min(
                        this.effectVarPage + (i === 0 ? -1 : 1),
                        this.effectVarPages - 1,
                    ),
                );

                if (next !== this.effectVarPage) {
                    this.effectVarPage = next;
                    this.draw(this.lastBeats);
                }
            }
        }

        if (this.layer === "vdo") {
            const { first, size } = this.videoWindow();
            const videos = this.operationList.chart.videos;

            // 右侧一列 id 按钮：切换"看哪条视频"
            for (let i = 0; i < size; i++) {
                const path = this.videoButtons[i];
                if (!path) continue;

                if (context.isPointInPath(path, canvasCoord.x, canvasCoord.y)) {
                    this.videoLine = first + i;
                    this.draw(this.lastBeats);
                }
            }

            /*
             * 「+」/「ⓘ」只派事件，面板由页面那层弹 —— 画布不知道
             * 移动端该用折叠面板还是桌面端该用侧栏，也不该知道。
             */
            if (
                this.videoAddButton &&
                context.isPointInPath(
                    this.videoAddButton,
                    canvasCoord.x,
                    canvasCoord.y,
                )
            ) {
                this.parentEditorSet.dispatchEvent(new Event("videoadd"));
            }

            if (
                this.videoInfoButton &&
                context.isPointInPath(
                    this.videoInfoButton,
                    canvasCoord.x,
                    canvasCoord.y,
                )
            ) {
                const video = videos[this.videoLine];
                if (video) {
                    this.parentEditorSet.dispatchEvent(
                        Object.assign(new Event("videoinfo"), { video }),
                    );
                }
            }
        }
        context.restore();
    }

    /**
     * 这一下点在**画在顶层的按钮**上了吗？
     *
     * 层名、line、变量列翻页、视频那两个「+ / ⓘ」，都画在序列条带上面，而且
     * 都是 `resetTransform` 后的屏幕坐标。序列条带的命中区是整个高度，所以
     * 点按钮时如果先去问 `selectionManager`，就会被告知"你点进了那条序列"。
     *
     * 只做判定、不执行 —— 真正的处理在 `downHandler` 下面那段，两条路都还要
     * 走一遍（按钮自己也要响应）。
     */
    private hitsOverlayButton(canvasCoord: Coordinate): boolean {
        const context = this.context;
        const paths: (Path2D | null)[] = [...this.layerButtons];

        if (this.layer === "eff") {
            const { size } = this.effectLineWindow();

            paths.push(
                // 只算这一屏真正画出来的 line 按钮；隐藏的那些不能挡点击
                ...this.effectLineButtons.slice(0, size),
                this.effectAddButton,
                ...this.effectVarPageButtons,
            );
        }

        // 视频按钮只存在于 vdo 层，其他层不能拿上次的路径误拦截点击
        if (this.layer === "vdo") {
            const { size } = this.videoWindow();

            paths.push(
                ...this.videoButtons.slice(0, size),
                this.videoAddButton,
                this.videoInfoButton,
            );
        }

        context.save();
        context.resetTransform();

        const hit = paths.some(
            (path) =>
                path !== null &&
                context.isPointInPath(path, canvasCoord.x, canvasCoord.y),
        );

        context.restore();

        return hit;
    }

    override updateMatrix(): void {
        super.updateMatrix();
        this.timeRatio = this.innerHeight / this.timeSpan;
    }
}

/**
 * 事件序列编辑器基类。
 *
 * 简单介绍三个矩阵：
 * - `matrix`: 用于事件实际值到编辑器坐标转换（仅`NumericEventCurveEditor`使用）
 * - `canvasMatrix`：用于编辑器坐标到Canvas坐标转换，该矩阵等价于`context.getTransform()`
 * - `elementMatrix`：用于元素`offsetX`/`offsetY`到Canvas坐标的转换。（即，有时候Canvas的`width`和`height`不为物理大小）
 *
 *
 */
export abstract class EventSequenceEditor<
    VT extends EventValueESType,
> extends EventSequenceEditorBase {
    readonly valueType: EventValueTypeOfType<VT>;
    /**
     * `declare` 而不是 `override readonly type: EventType;`
     *
     * 带 `override` 但**没有初始化器**的字段声明，在 `useDefineForClassFields`
     * （target ES2022 的默认值）下会被发射成自有属性，把基类构造函数
     * （`public readonly type` 参数属性）赋好的值覆盖成 undefined。
     * `this.type` 是这个编辑器判断 bpm / easing / speed 分支的依据，
     * 被覆盖后 `EventType[this.type]` 全是 undefined。
     *
     * 与 kipphi 侧 `EventNodeLike.parentSeq` 是同一类问题。
     */
    declare readonly type: EventType;

    target: EventNodeSequence<VT>;
    targetEasing?: TemplateEasing;

    nodeHeight = 30;
    nodeWidth = 30;

    /** 用于范围选取框的颜色 */
    scopingColor = "#FAA";

    state: EventCurveEditorState;

    _selectedNode: WeakRef<EventStartNode | EventEndNode>;

    newNodeState: NewNodeState = NewNodeState.controlsBoth;
    /** 范围选择方式：默认并集（原来只有 Shift 入口会设，按钮入口会是 undefined） */
    selectState: SelectState = SelectState.extend;
    lastSelectState: SelectState = SelectState.extend;

    selectedNode: EventStartNode<VT> | EventEndNode<VT> = null;

    autoRangeEnabled: boolean = true;

    clipboard: Set<EventStartNode<VT>> = new Set();

    /**
     * 该节点是否有「背靠背」的同值伙伴（交界处的 `end` 与下一个 `start`）。
     *
     * 基类不做判断；{@linkcode NumericEventCurveEditor} 按 `value` 实现。
     */
    protected isSameValueLinked(
        _node: EventStartNode<VT> | EventEndNode<VT>,
    ): boolean {
        return false;
    }

    /**
     * 桌面 D / A：放大 / 缩小一级。
     *
     * 基类不做 —— 放大镜只对**有值维度**的曲线编辑器有意义，
     * 实现在 `NumericEventCurveEditor`。
     */
    stepZoom(_delta: number): void {}

    /** 按住节点 → 定住放大镜中心（数值曲线编辑器实现） */
    protected focusMagnifier(): void {}
    nodesSelection: Set<EventStartNode<VT>> = new Set();

    /**
     * 拖动开始时的值快照（多选联动用）。
     *
     * 按下的节点在 `nodesSelection` 里时，整批按「自己的起点 + 同一个偏移」
     * 移动；各自累加会把间距拉歪。`null` 表示这次只拖一个。
     */
    dragGroupStart: Map<
        EventStartNode<any>,
        { value: number; beats: number }
    > | null = null;

    /** 拖动期间的预览位置（ghost）；松手时一次性提交 */
    dragGhost: Map<EventStartNode<any>, { value: number; beats: number }> | null =
        null;

    /**
     * 框选起点的世界坐标：`y` 始终是谱面拍数；
     * 数值序列的 `x` 是值，非数值序列的 `x` 是画布像素（横向不滚动）。
     */
    protected scopeAnchor: { x: number; y: number } | null = null;

    /**
     * 当前框选起点对应的画布坐标。
     *
     * 不能直接复用按下时的 `startingCanvasPoint`：自动滚动后视野变了，
     * 起点必须仍钉在原来的世界位置上。非数值序列横向不滚动，x 用像素。
     */
    protected scopeStartCanvas(): Coordinate {
        if (!this.scopeAnchor) return this.startingCanvasPoint;

        return new Coordinate(
            this.scopeAnchor.x,
            -(this.scopeAnchor.y - this.lastBeats) * this.timeRatio +
                this.innerHeight * this.timeBasis,
        );
    }

    /**
     * 松手时落在垃圾桶上：外层置位，`upHandler` 里改成删除。
     *
     * 不能由外层直接删完 `return` —— 那样会跳过下面的状态收尾，`state` 停在
     * `selecting`，下一次 `mousemove` 又走 `updateDragGhost` 把 ghost 重建出来。
     */
    dropToTrashOnRelease = false;

    constructor(
        type: EventType,
        canvas: HTMLCanvasElement,
        clippingRect: LTWH,
        operationList: O.OperationList,
        parentEditorSet: EventSequenceEditors,
    ) {
        super(type, canvas, clippingRect, operationList, parentEditorSet);
        if (type === EventType.alpha) {
            this.autoRangeEnabled = false;
        }
        this.state = EventCurveEditorState.select;

        this.selectionManager = new SelectionManager();

        // 下面有一堆监听器
        // #region
        window.addEventListener("keydown", (e: KeyboardEvent) => {
            // 踩坑：Canvas不能获得焦点
            if (!this.mouseIn || !this.active) {
                return;
            }
            if (document.activeElement !== document.body) {
                return;
            }
            e.preventDefault();
            if (e.key === "Shift") {
                if (
                    this.state === EventCurveEditorState.selectScope ||
                    this.state === EventCurveEditorState.selectingScope
                ) {
                    return;
                }
                this.state = EventCurveEditorState.selectScope;
                this.selectState = this.lastSelectState;
                this.transientModeReturn = EventCurveEditorState.select;
                this.draw();
                return;
            }
            // 桌面端：D 放大一级、A 缩小一级（焦点不在画布时上面已经 return 了）
            if (e.key.toLowerCase() === "d") {
                this.stepZoom(1);

                return;
            }

            if (e.key.toLowerCase() === "a") {
                this.stepZoom(-1);

                return;
            }

            /*
             * 复制粘贴走键位表（`keybindings.ts`）：`Ctrl+C` 复制，
             * `Ctrl+V` 粘贴、`Ctrl+X` 粘贴后删源，加 `Alt` = 强制保持原序列、
             * 加 `Shift` = 强制聚合到当前序列。裸 `V`/`X`/`C` 不再响应。
             */
            const hotkey = resolveHotkey(e, this.hotkeyOverrides);

            if (hotkey) {
                if (hotkey === "copy") this.copy();
                else this.pasteByHotkey(hotkey);

                this.draw();

                return;
            }

            switch (e.key.toLowerCase()) {
                case "r":
                    if (e.ctrlKey) {
                        return;
                    }
                    this.placeNode(
                        this instanceof NumericEventCurveEditor
                            ? (this.pointedValue as VT)
                            : null,
                    );
            }
        });
        window.addEventListener("keyup", (e: KeyboardEvent) => {
            if (!this.active) {
                return;
            }
            if (e.key === "Shift") {
                if (
                    this.state === EventCurveEditorState.selectScope ||
                    this.state === EventCurveEditorState.selectingScope
                ) {
                    this.state = EventCurveEditorState.select;
                    this.selectState = SelectState.none;
                    this.transientModeReturn = null;
                    this.draw();
                }
            }
        });
        // #endregion
    }
    override addEventListener<T extends keyof KPANodeEventMap>(
        type: T,
        listener: (event: KPANodeEventMap[T]) => void,
        options?: EventListenerOptions,
    ): void {
        super.addEventListener(type, listener, options);
    }

    /**
     * 预览位置用**吸附后**的 value / time 算，和真节点同一套坐标
     *（`calculatePos()` 也是 `new Coordinate(value, beats - beats0).mul(matrix)`）。
     */
    private syncPreviewPoint(): void {
        if (!this.pointedTime || this.pointedValue === undefined) return;

        const offset = TC.toBeats(this.pointedTime) - (this.lastBeats ?? 0);
        const pos = new Coordinate(
            this.pointedValue as unknown as number,
            offset,
        ).mul(this.matrix);

        this.previewPoint = { x: pos.x, y: pos.y };
    }

    /** 外层进入"待粘贴"时置 true：预览要画**整串**节点 */
    pastePreviewMode = false;

    /**
     * 粘贴预览：剪贴板里每个节点的落点。
     *
     * 对齐规则照抄 `paste()`：最早的那个对齐到指针时间，其余整体平移
     *（`EventNode.setToNewOrderedArray` 就是这么排的）。
     */
    pasteGhosts: { value: number; time: TimeT }[] = [];

    private syncPasteGhosts(): void {
        const clipboard = this.clipboard;

        if (!clipboard || clipboard.size === 0 || !this.pointedTime) {
            this.pasteGhosts = [];

            return;
        }

        const nodes = [...clipboard] as unknown as {
            time: TimeT;
            value: unknown;
        }[];

        nodes.sort((a, b) => (TC.gt(a.time, b.time) ? 1 : -1));

        const offset = TC.sub(this.pointedTime, nodes[0]!.time);

        this.pasteGhosts = nodes.map((node) => ({
            value: node.value as number,
            time: TC.add(node.time, offset),
        }));
    }

    override clearPreview(): void {
        super.clearPreview();
        this.pasteGhosts = [];
    }

    override beginPreview(): void {
        this.syncPreviewPoint();

        if (this.pastePreviewMode) this.syncPasteGhosts();
    }

    override movePreview(): void {
        // 没有预览就别建 —— 否则任何模式下一移动指针都会冒出个幽灵节点
        if (!this.previewPoint) return;

        this.syncPreviewPoint();

        if (this.pastePreviewMode) this.syncPasteGhosts();
    }

    /**
     * 预览画**真节点的贴图**（North / South 那两张），半透明。
     *
     * 位置和 `drawSequence` 里一致：start 节点在曲线点**上方**、
     * end 节点在**下方**，这样预览一看就知道落点长什么样。
     */
    override drawPreviewMarker(): void {
        const { context } = this;
        const width = this.nodeWidth;
        const height = this.nodeHeight;
        const beats = this.lastBeats ?? 0;
        // `matrix` 在基类类型里没有声明，收窄一次（形状交给 Coordinate.mul 自己认）
        const matrix = (this as unknown as Record<string, never>)["matrix"];

        /*
         * 一对节点（start 在上、end 在下）：三角形只看时间维度朝向 ——
         * start 的面对面伙伴在更晚的时刻，尖端朝上；end 的伙伴更早，尖端朝下。
         */
        const paintPair = (value: number, nodeBeats: number): void => {
            const pos = new Coordinate(value, nodeBeats - beats).mul(matrix);

            this.paintNode(
                context,
                pos.x - width / 2,
                pos.y - height,
                width,
                height,
                NODE_START_COLOR,
                -Math.PI / 2,
                pos.y,
            );
            this.paintNode(
                context,
                pos.x - width / 2,
                pos.y,
                width,
                height,
                NODE_END_COLOR,
                Math.PI / 2,
                pos.y,
            );
        };

        /*
         * 单个节点（start 在上、end 在下）。
         *
         * 拖动预览要能用它 —— 只拖一个节点时就该只看到一个副本，不能按
         * "一段的两个端点"成对画出来（那样看起来像带着背靠背的伙伴）。
         */
        const paintOne = (
            node: any,
            value: number,
            nodeBeats: number,
            isEnd: boolean,
        ): void => {
            const pos = new Coordinate(value, nodeBeats - beats).mul(matrix);
            const linked =
                this.sameValueLinked && this.isSameValueLinked(node);

            this.paintNode(
                context,
                pos.x - width / 2,
                isEnd ? pos.y : pos.y - height,
                width,
                height,
                linked
                    ? NODE_LINKED_COLOR
                    : isEnd
                      ? NODE_END_COLOR
                      : NODE_START_COLOR,
                isEnd ? Math.PI / 2 : -Math.PI / 2,
                pos.y,
            );
        };

        /*
         * 两类预览分开画：
         *   · `pasteGhosts` —— 粘贴的整串节点，按"一对"画才看得出排列；
         *   · `dragGhost`   —— 拖动中的目标位置，**每个节点画一个**。
         */
        const pasted = this.pasteGhosts.map((ghost) => ({
            value: ghost.value,
            beats: TC.toBeats(ghost.time),
        }));
        const dragged = this.dragGhost
            ? [...this.dragGhost].map(([node, ghost]) => ({
                  node,
                  value: ghost.value,
                  beats: ghost.beats,
                  // 拖动时 end 节点也会进 ghost（拖的就是它），按实际类型画
                  isEnd: (node as unknown) instanceof EventEndNode,
              }))
            : [];

        if (pasted.length > 0 || dragged.length > 0) {
            context.save();
            context.globalAlpha = 0.6;

            for (const ghost of pasted) paintPair(ghost.value, ghost.beats);
            for (const ghost of dragged) {
                paintOne(ghost.node, ghost.value, ghost.beats, ghost.isEnd);
            }

            context.restore();

            return;
        }

        if (!this.previewPoint) return;

        const { x, y } = this.previewPoint;

        context.save();
        context.globalAlpha = 0.6;

        // 放置预览和落地后长得一样：start 在上朝上、end 在下朝下
        this.paintNode(
            context,
            x - width / 2,
            y - height,
            width,
            height,
            NODE_START_COLOR,
            -Math.PI / 2,
            y,
        );
        this.paintNode(
            context,
            x - width / 2,
            y,
            width,
            height,
            NODE_END_COLOR,
            Math.PI / 2,
            y,
        );

        context.restore();
    }

    /** 松手才真的建节点（预览阶段什么都没建） */
    override commitPreview(): void {
        if (!this.previewPoint) return;

        this.clearPreview();
        this.placeNode(this.pointedValue);
        this.wasEditing = true;

        // 单次 edit：放完回到原模式；持久 edit：留在 edit 接着放
        if (this.transientModeReturn !== null) {
            this.state = this.transientModeReturn;
            this.transientModeReturn = null;
        } else {
            this.state = EventCurveEditorState.edit;
        }

        this.draw(this.lastBeats);
    }

    placeNode(value: VT) {
        const time: TimeT = this.pointedTime;
        const prev = this.target.getNodeAt(TC.toBeats(time));
        if (TC.eq(prev.time, time)) {
            return;
        }
        value = value ?? prev.value;
        let node: EventStartNode<VT>, endNode: EventEndNode<VT>;
        if (this.target instanceof EffectNodeSequence) {
            /*
             * 特效序列必须用 `EffectStartNode` / `EffectEndNode`：普通
             * `EventStartNode` 没有 `vars` / `isEmpty`，插进去之后
             * `sequence.effects()` 会直接抛错。求值器也由构造器固定成
             * 常量求值器，不能像普通序列那样再覆盖。
             */
            (node as any) = new EffectStartNode(time, String(prev.value ?? ""));
            (endNode as any) = new EffectEndNode(time);
            EventNode.connect(endNode, node);
            this.operationList.do(new O.EventNodePairInsertOperation(node, prev));
            this.selectedNode = node;
            return;
        } else if (this.type === EventType.bpm) {
            (node as any as BPMStartNode) = new BPMStartNode(
                time,
                value as number,
            );
            (endNode as any as BPMEndNode) = new BPMEndNode(time);
        } else {
            endNode = new EventEndNode(
                time,
                this.newNodeState === NewNodeState.controlsStart
                    ? prev.value
                    : value,
            );
            node = new EventStartNode(
                time,
                this.newNodeState === NewNodeState.controlsEnd
                    ? prev.value
                    : value,
            );
        }
        node.evaluator = EasedEvaluator.getEvaluatorFromEasing<VT>(
            this.valueType,
            this.parentEditorSet.useEasing,
        ) as unknown as EasedEvaluator<VT>;
        EventNode.connect(endNode, node);
        // this.editor.chart.getComboInfoEntity(startTime).add(note)
        this.operationList.do(new O.EventNodePairInsertOperation(node, prev));
        if (this.type === EventType.bpm) {
            this.dispatchEvent(new KPABPMAffectedEvent());
        }
        this.selectedNode = node;
    }

    override drawCoordination(beats: number) {
        const [boundLeft, boundTop, boundWidth, boundHeight] =
            this.clippingRect;
        const { innerHeight, innerWidth } = this;
        const {
            timeGridInterval: timeGridSpan,
            timeRatio,
            context,
            timeBasis,
        } = this;

        const timeDivisor = this.parentEditorSet.timeDivisor;

        /*
         * 清屏 / 铺底色走**屏幕坐标**：放大时 context 原点被平移了
         * （见 `updateMatrix`），还按 `-boundWidth/2` 算会留下一圈残影。
         */
        context.save();
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.clearRect(0, 0, this.canvas.width, this.canvas.height);
        context.fillStyle = this.backgroundColor;
        context.fillRect(0, 0, this.canvas.width, this.canvas.height);
        context.restore();

        // 同上：canvas.width 变化会重置 context 状态，字体必须每次绘制都设
        const labelFontSize = Math.max(
            9,
            Math.round(scaleFont(30, this.logicalWidth)),
        );
        const labelFont = "Phigros, sans-serif";

        context.font = `${labelFontSize}px ${labelFont}`;
        context.textAlign = "left";

        // const beatCents = beats * 100
        // const middleValue = Math.round(-this.basis / this.valueRatio)
        // const basis = -medianOf(valueRange) / lengthOf(valueRange) * this.innerHeight;
        // 计算上下界
        // 画布上的状态文字（State / Beats / Selected …）已移到工具栏按钮里

        // 数值序列也要水印 —— 这个 override 原来漏了，moveX / alpha / speed 全看不见
        this.drawSequenceName();

        context.save();
        context.strokeStyle = this.timeGridColor;
        context.fillStyle = this.timeGridColor;

        context.lineWidth = 3;

        /*
         * 网格的纵向位置一律**过 `matrix`**，和节点同一套换算 —— 放大时
         * `matrix` 里带着缩放和偏移，网格跟着走就不会错位。
         */
        const anchor = this.magnifier?.zooming ? this.zoomAnchor : null;
        const center = anchor ? anchor.y : beats;

        /*
         * 遍历范围以 `center` 为**对称中心**取 `±timeSpan`。
         *
         * 之前按 `timeBasis` 偏（`(-0.5 + timeBasis)`）—— 那道偏移是给"未放大
         * 时 `beats` 在底部"用的；放大后 `center` 是视野正中，再套一层就只剩
         * 上半屏，表现为"下面缺几根时间线"。
         *
         * 非放大时 `center = beats`，多画半屏落在画布外，无害。
         */
        const stopBeats =
            Math.ceil((center + this.timeSpan) / timeGridSpan) * timeGridSpan;
        const startBeats =
            Math.ceil(
                (center - this.timeSpan) / timeGridSpan - 1,
            ) * timeGridSpan;

        /*
         * 相对化序列（uniform / 视频 alpha·dim）要同时显示两套拍数。
         *
         * **主刻度（括号外）一定是整数** —— 粗线就落在它上面；次刻度（括号里）
         * 可能是带分数。主刻度默认是 local（序列坐标系），切到 global 之后
         * 粗线按绝对拍对齐，带分数的就换成 local 那一侧。
         */
        const offset = this.axisOffset;
        const primaryIsGlobal = this.axisPrimary === "global" && offset !== 0;

        // 粗线起点：按主刻度对齐。global 模式下 local 坐标里第一条落在 -offset 处
        const origin = primaryIsGlobal ? -offset : 0;
        const firstLine =
            Math.ceil((startBeats - origin) / timeGridSpan) * timeGridSpan + origin;

        /*
         * 主标签和带分数标签共用 `middle` 基线，但整块要**压在线的上方**
         * （上移约 0.7 行）—— 直接用 `middle` 对齐线的 y 会被横线穿过。
         */
        context.textBaseline = "middle";

        for (let time = firstLine; time < stopBeats; time += timeGridSpan) {
            const y = this.beatToY(time - beats);

            // 横线铺满整块画布（`±innerWidth/2` 就是屏幕左右边缘）
            drawLine(context, innerWidth / 2, y, -innerWidth / 2, y);

            const primary = primaryIsGlobal ? time + offset : time;
            const secondary = primaryIsGlobal ? time : time + offset;
            const primaryText = String(primary);
            const labelX = -innerWidth / 2 + 10;
            const labelY = y - Math.round(labelFontSize * 0.72);

            context.fillText(primaryText, labelX, labelY);

            if (offset !== 0) {
                /*
                 * 次刻度包在括号里：`12 (48)`。
                 *
                 * 带分数时用 `drawBeatLabel` 画成**数学课本那种竖排**
                 * （整数 + 上下两行分数 + 横线），括号跟着一起走：
                 *
                 *     12 ( 100 + 1 )
                 *                —  ← 括号高度随分数走
                 *                3
                 *
                 * 分母用 kipphi 的 `numberToRatio` 而不是"按刻度步长取倒数"：
                 * 基准是 1/3 时用 1/4 的步长会被舍成 1/4。
                 */
                let cursor = labelX + context.measureText(primaryText).width + 5;

                context.fillText("(", cursor, labelY);
                cursor += context.measureText("(").width;

                const whole = Math.trunc(secondary);
                const [numerator, denominator] = numberToRatio(secondary - whole);

                cursor = drawBeatLabel(
                    context,
                    cursor,
                    labelY,
                    whole,
                    numerator,
                    denominator,
                    labelFontSize,
                    labelFont,
                );

                context.fillText(")", cursor + 1, labelY);
            }

            context.save();
            context.lineWidth = 1;
            for (let i = 1; i < timeDivisor; i++) {
                const minorY = this.beatToY(time + i / timeDivisor - beats);

                drawLine(
                    context,
                    innerWidth / 2,
                    minorY,
                    -innerWidth / 2,
                    minorY,
                );
            }
            context.restore();
        }
        context.restore();
        context.lineWidth = 3;

        // 基线：`beats` 那一拍所在的位置
        const baselineY = this.beatToY(0);

        drawLine(
            context,
            innerWidth / 2,
            baselineY,
            -innerWidth / 2,
            baselineY,
        );
        context.strokeStyle = this.gridColor;
    }
    override draw(beats?: number) {
        beats = beats || this.lastBeats || 0;
        this.updateMatrix();
        const { context, selectionManager } = this;
        selectionManager.refresh();
        if (!this.target) {
            const context = this.context;
            context.save();
            const clippingRect = this.clippingRect;
            context.clearRect(
                -clippingRect[2] / 2,
                -clippingRect[3] / 2,
                clippingRect[2],
                clippingRect[3],
            );
            context.fillStyle = this.gridColor;
            context.textAlign = "center";
            context.textBaseline = "middle";

            // 提示文案里用 `\n` 分行：整句一行在窄屏上会超界（画布被裁掉一部分）
            const text =
                this.type !== EventType.easing
                    ? messages.NO_TARGET(
                          this.parentEditorSet.selectedLayer,
                          EventType[this.type],
                      )
                    : messages.NO_TARGET_EASING();
            const fontSize = scaleFont(24, this.logicalWidth);
            const lines = text.split("\n");
            const lineHeight = Math.round(fontSize * 1.35);
            // 多行时整体居中：第一行往上抬
            const firstY = -((lines.length - 1) * lineHeight) / 2;

            context.font = `${fontSize}px Phigros`;

            lines.forEach((line, index) => {
                context.fillText(line, 0, firstY + index * lineHeight);
            });
            context.restore();
            this.putReturnButton();
            return;
        }
        this.drawCoordination(beats);
        const startBeats = beats - this.timeSpan * (0.5 + this.timeBasis);
        const endBeats = beats + this.timeSpan * (0.5 + this.timeBasis);
        // 该数组用于自动调整网格
        // const valueArray = [];

        const line = this.targetLine;
        let len: number;
        if (
            line &&
            [
                EventType.moveX,
                EventType.moveY,
                EventType.alpha,
                EventType.rotate,
                EventType.speed,
                EventType.scaleX,
                EventType.scaleY,
                EventType.color,
                EventType.text,
            ].includes(this.type) &&
            !line.group.isDefault()
        ) {
            const group = line.group;
            const parent = this.parentEditorSet;
            context.save();
            context.font = `${scaleFont(25, this.logicalWidth)}px Phigros`;
            len = group.judgeLines.length;
            for (let i = 0; i < len; i++) {
                const judgeLine = group.judgeLines[i]!;
                if (judgeLine === line) {
                    // 跳过本判定线，因为它在最后绘制
                    continue;
                }
                const sequence =
                    this.type === EventType.speed
                        ? judgeLine.speedSequence
                        : parent.selectedLayer === "ex"
                          ? judgeLine.extendedLayer[EventType[this.type]]
                          : judgeLine.eventLayers[parent.selectedLayer][
                                EventType[this.type]
                            ];
                if (!sequence) {
                    continue;
                }
                context.strokeStyle =
                    context.fillStyle = `hsl(${(i / len) * 360}, 80%, 75%)`;
                context.globalAlpha = 1;
                context.fillText(`${judgeLine.id}`, i * 14, 60);
                context.globalAlpha = 0.5;
                this.drawSequence(
                    sequence,
                    beats,
                    startBeats,
                    endBeats,
                    i,
                    len,
                );
            }
            context.restore();
        }

        // 抬高真正的目标序列之优先级
        selectionManager.setBasePriority(1);
        this.drawSequence(
            this.target,
            beats,
            startBeats,
            endBeats,
            len ? len - 1 : 0,
            len ?? 1,
        );
        selectionManager.setBasePriority(0);

        this.putReturnButton();

        if (this.state === EventCurveEditorState.selectingScope) {
            const start = this.scopeStartCanvas();
            const { canvasPoint } = this;
            context.save();
            context.lineWidth = 3;
            context.strokeStyle = this.scopingColor;
            context.strokeRect(
                start.x,
                start.y,
                canvasPoint.x - start.x,
                canvasPoint.y - start.y,
            );
            context.restore();
        }
        this.lastBeats = beats;
    }
    putReturnButton() {
        const { context, selectionManager } = this;
        const width = this.innerWidth / 4;
        const height = this.innerHeight / 20;

        // 圆角矩形按钮，和其它按钮同一套样式（不是裸的矩形 + 文字）
        drawButton(
            context,
            {
                id: "return",
                spec: { id: "return", label: "← general" },
                x: -this.innerWidth / 2,
                y: -this.innerHeight / 2,
                width,
                height,
            },
            OVERVIEW_PALETTE,
            { radius: 6, fontSize: Math.max(12, Math.round(height * 0.5)) },
        );

        selectionManager.add({
            left: -this.innerWidth / 2,
            top: -this.innerHeight / 2,
            width: this.innerWidth / 4,
            height: this.innerHeight / 20,
            target: "return",
            priority: 10,
        });
    }
    /**
     * 画一个节点。
     *
     * 普通节点是**圆角等边三角形**，朝向只看时间维度（只有两种朝向）：
     * start 的面对面伙伴在更晚时刻，尖端朝上（`-π/2`）；end 的伙伴更早，
     * 尖端朝下（`+π/2`）。
     *
     * 合并（紫节点）模式下的紫节点是**圆角菱形**：背靠背的同值一对节点
     * （交界处的 end + start）合成一个 60° 的菱形，以交界时刻为水平对角线
     * 的中心。两个节点各自都会画同一个菱形，重叠后就是一个完整菱形。
     *
     * `(x, y, width, height)` 是节点的轴对齐外框，三角形/菱形都居中画在里面，
     * 命中区也继续用这个外框；`anchorY` 是该节点所在时刻的 canvas y
     * （菱形以它为水平对角线），缺省用外框中心。
     */
    protected paintNode(
        context: CanvasRenderingContext2D,
        x: number,
        y: number,
        width: number,
        height: number,
        color: string,
        angle: number = -Math.PI / 2,
        anchorY?: number,
    ): void {
        const size = Math.min(width, height);
        const centerX = x + width / 2;
        const centerY = y + height / 2;

        context.save();
        context.fillStyle = color;

        if (color === NODE_LINKED_COLOR) {
            /*
             * 合并模式：圆角菱形。
             *
             * 短对角线（水平）= 边长 = size，长对角线（竖直）= √3 × size，
             * 所以顶 / 底角为 60°、左右角为 120°。竖直方向以 `anchorY`
             * （交界时刻）为中心，两个背靠背节点画出来的菱形完全重合。
             */
            const halfWidth = size / 2;
            const halfHeight = halfWidth * Math.sqrt(3);
            const rhombusY = anchorY ?? centerY;

            roundedPolygonPath(
                context,
                [
                    { x: centerX, y: rhombusY - halfHeight },
                    { x: centerX + halfWidth, y: rhombusY },
                    { x: centerX, y: rhombusY + halfHeight },
                    { x: centerX - halfWidth, y: rhombusY },
                ],
                size * 0.14,
            );
        } else {
            /*
             * 圆角等边三角形，尖端指向 `angle`。
             *
             * 边长取外框边长（最大宽度刚好等于 size）；外接圆半径
             * `size / √3`。三角形的重心 / 外心在 1/3 处，直接以中心画会
             * 上下不对称，所以沿尖端方向回退 R/4，让外框与节点框居中对齐。
             */
            const radius = size / Math.sqrt(3);
            const tipX = Math.cos(angle);
            const tipY = Math.sin(angle);
            const cx = centerX - (tipX * radius) / 4;
            const cy = centerY - (tipY * radius) / 4;
            const points = [0, 1, 2].map((index) => {
                const theta = angle + (index * Math.PI * 2) / 3;

                return {
                    x: cx + Math.cos(theta) * radius,
                    y: cy + Math.sin(theta) * radius,
                };
            });

            roundedPolygonPath(context, points, size * 0.14);
        }

        context.fill();
        context.restore();
    }

    drawSequence(
        sequence: EventNodeSequence<VT>,
        beats: number,
        startBeats: number,
        endBeats: number,
        index: number,
        total: number,
    ): void {
        const { selectionManager, context } = this;
        const NODE_HEIGHT = this.nodeHeight;
        const NODE_WIDTH = this.nodeWidth;

        let previousEndNode:
            EventEndNode<VT> | EventNodeLike<NodeType.HEAD, VT> =
            sequence.getNodeAt(startBeats < 0 ? 0 : startBeats).previous ||
            sequence.head; // 有点奇怪的操作

        const yZero = this.innerHeight * this.timeBasis;

        // 我很少用do while循环。这里确实不需要检查第一次，肯定至少画出一根
        do {
            const startNode = previousEndNode.next!;
            const endNode = startNode.next;
            if (endNode.type === NodeType.TAIL) {
                break;
            }
            const startXY = this.calculatePos(beats, startNode, index, total);
            const endXY = this.calculatePos(beats, endNode, index, total);
            const [startX, startY] = startXY;
            const [endX, endY] = endXY;
            const topY = startY;
            const topEndY = endY;

            const sheight =
                this.selectedNode === startNode
                    ? NODE_HEIGHT * 1.5
                    : NODE_HEIGHT;
            const swidth =
                this.selectedNode === startNode ? NODE_WIDTH * 1.5 : NODE_WIDTH;
            const eheight =
                this.selectedNode === endNode ? NODE_HEIGHT * 1.5 : NODE_HEIGHT;
            const ewidth =
                this.selectedNode === endNode ? NODE_WIDTH * 1.5 : NODE_WIDTH;

            const leftX = startX - swidth / 2;
            const leftEndX = endX - ewidth / 2;

            selectionManager.add({
                target: startNode,
                left: leftX,
                top: topY - sheight,
                width: swidth,
                height: sheight,
                priority: 1,
            });
            selectionManager.add({
                target: endNode,
                left: leftEndX,
                top: topEndY,
                width: ewidth,
                height: eheight,
                priority: 1,
            });

            const selected = this.nodesSelection.has(startNode);
            /*
             * 背靠背联动：**交界处**成对的那两个才变紫，线本身保持原色。
             *
             * 一段内部的 `start → end` 隔着整段时间（面对面），各自判断；
             * 序列第一个 start 左边没有 end，天然配不上对，也就不会紫。
             */
            const linkedStart =
                this.sameValueLinked && this.isSameValueLinked(startNode);
            const linkedEnd =
                this.sameValueLinked && this.isSameValueLinked(endNode);

            if (selected) {
                context.save();
                context.strokeStyle = "cyan";
            }

            this.strokeCurve(
                context,
                startNode as NonLastStartNode<VT>,
                endNode,
                startXY,
                endXY,
                beats,
            );
            if (selected) {
                context.restore();
            }

            // 节点用 canvas 直接画：开始蓝、结束红、成对的紫
            // 三角形只看时间维度朝向：start 朝上（伙伴在更晚的时刻）、end 朝下
            this.paintNode(
                context,
                leftX,
                topY - sheight,
                swidth,
                sheight,
                linkedStart ? NODE_LINKED_COLOR : NODE_START_COLOR,
                -Math.PI / 2,
                startY,
            );
            this.paintNode(
                context,
                leftEndX,
                topEndY,
                ewidth,
                eheight,
                linkedEnd ? NODE_LINKED_COLOR : NODE_END_COLOR,
                Math.PI / 2,
                endY,
            );
            // console.log(this.type, EventType.speed)
            if (this.type === EventType.speed) {
                // console.log(startNode)
                // console.log(startNode.easing)
                context.lineWidth = 1;
                context.fillText(startNode.floorPosition.toFixed(4), startX, 0);
                context.lineWidth = 3;
            }
            previousEndNode = endNode;
        } while (
            TC.toBeats((previousEndNode as EventEndNode<VT>).time) < endBeats
        );
        if (previousEndNode.next!.next.type === NodeType.TAIL) {
            const lastStart = previousEndNode.next!;
            const startXY = this.calculatePos(beats, lastStart, index, total);
            const [startX, startY] = startXY;
            // 末段起点被选中时也要放大，和其它节点保持一致
            const lastSelected = this.selectedNode === lastStart;
            const lastWidth = lastSelected ? NODE_WIDTH * 1.5 : NODE_WIDTH;
            const lastHeight = lastSelected ? NODE_HEIGHT * 1.5 : NODE_HEIGHT;
            const topY = startY - lastHeight;
            const selected = this.nodesSelection.has(lastStart);
            // 末段起点同样只看左边的交界处（第一个 start 天然没有伙伴）
            const linked =
                this.sameValueLinked && this.isSameValueLinked(lastStart);

            if (selected) {
                context.save();
                context.strokeStyle = "cyan";
            }
            this.strokeLastLineSegment(context, lastStart, startXY);
            if (selected) {
                context.restore();
            }
            this.paintNode(
                context,
                startX - lastWidth / 2,
                startY - lastHeight,
                lastWidth,
                lastHeight,
                linked ? NODE_LINKED_COLOR : NODE_START_COLOR,
                // 末段 start 没有面对面伙伴，尖端默认朝上（时间增大方向）
                -Math.PI / 2,
                startY,
            );
            selectionManager.add({
                target: lastStart,
                left: startX - lastWidth / 2,
                top: topY,
                width: lastWidth,
                height: lastHeight,
                priority: 1,
            });
        }
    }

    /**
     *
     * @param beats
     * @param node
     * @param seqIndex
     * @returns 节点参考点的虚拟坐标
     */
    abstract calculatePos(
        beats: number,
        node: EventStartNode<VT> | EventEndNode<VT>,
        seqIndex: number,
        total: number,
    ): [number, number];
    abstract strokeCurve(
        context: CanvasRenderingContext2D,
        startNode: NonLastStartNode<VT>,
        endNode: EventEndNode<VT>,
        startXY: [number, number],
        endXY: [number, number],
        beats: number,
    ): void;
    abstract strokeLastLineSegment(
        context: CanvasRenderingContext2D,
        startNode: EventStartNode<VT>,
        startXY: [number, number],
    ): void;

    paste(deletesOriginal = false, keepOriginalSeq = false) {
        if (!this.active) {
            return;
        }
        const { lastBeats } = this;
        const clipboard = this.clipboard;
        const timeDivisor = this.parentEditorSet.timeDivisor;
        if (!clipboard || clipboard.size === 0) {
            return;
        }
        for (let ele of clipboard) {
            if (typeof ele.value === "number") {
                break;
            } else {
                return;
            }
        }
        if (!lastBeats) {
            this.notify("Have not rendered a frame");
        }
        const dest: TimeT = this.pointedTime;

        const [originalArr, newNodes] = EventNode.setToNewOrderedArray(
            dest,
            clipboard,
        );

        const returnComplex = () =>
            new O.MultiNodePasteOperation(
                newNodes as any,
                originalArr as any,
                this.target,
                { deletesOriginal, keepOriginalSeq },
            );

        this.operationList.tryDo(returnComplex);

        this.nodesSelection = new Set<EventStartNode<VT>>(newNodes);
        this.dispatchEvent(new KPANodeScopeselectedEvent(this.nodesSelection));
    }
    /**
     * 按热键动作粘贴。
     *
     * 智能模式（没按 `Alt` / `Shift`）：剪贴板里的节点**全部来自当前这条
     * 序列**时直接粘 —— 此时两种落点等价。其他情况先按聚合处理并提示。
     *
     * 和音符那边同一套判断，只是「当前序列」从 `targetNNList` 换成 `target`。
     */
    private pasteByHotkey(action: HotkeyAction): void {
        const clipboard = this.clipboard;

        if (!clipboard || clipboard.size === 0) {
            // `Ctrl+X` 不是剪切，而是「粘贴后删源」；没东西可粘要讲清楚
            if (action.endsWith("cut")) {
                const keys = mainPasteKeys();

                this.notifyHotkey(
                    messages.PASTE_EXPLAIN_CUT(keys.copy, keys.paste, keys.cut),
                    "info",
                );
            } else {
                this.notifyHotkey(messages.PASTE_EMPTY(), "info");
            }

            return;
        }

        const nodes = [...clipboard];

        // 复制 → 删掉源 → 再粘：`paste()` 会因为 `!parentSeq` 静默返回
        if (nodes.some((node) => !node.parentSeq)) {
            this.notifyHotkey(messages.PASTE_SOURCE_GONE(), "error");

            return;
        }

        const deletesOriginal = action.endsWith("cut");
        const origin = nodes[0]!.parentSeq;
        const sameOrigin = nodes.every((node) => node.parentSeq === origin);
        const atCurrent = sameOrigin && origin === this.target;

        let keepOriginal: boolean;

        if (action.startsWith("paste.origin")) {
            keepOriginal = true;
        } else if (action.startsWith("paste.current")) {
            keepOriginal = false;
        } else if (atCurrent) {
            keepOriginal = false;
        } else {
            /*
             * 智能模式遇到跨序列：先按「聚合到当前」落地，再把两个强制键告诉
             * 用户。等 canvas 弹窗做好之后，这里换成询问。
             */
            keepOriginal = false;
            this.notifyHotkey(
                messages.PASTE_SMART_FALLBACK(
                    describeBinding(DEFAULT_HOTKEYS["paste.origin.keep"]),
                    describeBinding(DEFAULT_HOTKEYS["paste.current.keep"]),
                ),
                "info",
            );
        }

        this.paste(deletesOriginal, keepOriginal);
    }

    /**
     * 往页面派一条提示。
     *
     * 名字带 `Hotkey` 是因为基类已经有一个 `notify(message: string)`（走
     * `parentEditorSet` 的文本通道）—— 那是给开发者看的英文串。
     *
     * 这里只发**消息 id**：文案归 i18n，canvas 包里不放中文字面量。派在
     * `parentEditorSet` 上，因为页面监听的是那个聚合对象，不是每个子编辑器。
     */
    private notifyHotkey(message: string, level: "info" | "error"): void {
        this.parentEditorSet.dispatchEvent(
            Object.assign(new Event("notify"), { message, level }),
        );
    }

    copy(): void {
        if (!this.active) {
            return;
        }
        this.clipboard = this.nodesSelection;
        this.nodesSelection = new Set<EventStartNode<VT>>();
    }

    /**
     *
     * @param this bpm和easing不允许创建
     */
    createTarget(this: EventSequenceEditor<VT>) {
        const line = this.targetLine;
        if (this.type === EventType.speed) {
            const seq = this.operationList.chart.createEventNodeSequence(
                this.type,
                `#${line.id}.speed`,
            );
            this.targetLine.speedSequence = seq as SpeedENS;
            // @ts-expect-error
            this.target = seq;
        } else if (this.type < EventType.speed) {
            // 前四个种类（如果枚举顺序变了可能出问题，但肯定不会变的（
            if (this.parentEditorSet.selectedLayer === "ex") {
                return;
            }
            const seq = this.operationList.chart.createEventNodeSequence(
                this.type,
                `#${line.id}.${this.parentEditorSet.selectedLayer}.${EventType[this.type]}`,
            );
            this.operationList.do(
                new O.JudgeLineENSChangeOperation(
                    line,
                    parseInt(this.parentEditorSet.selectedLayer),
                    // @ts-expect-error
                    EventType[this.type],
                    seq,
                ),
            );
            // @ts-expect-error
            this.target = seq;
        } else {
            if (this.parentEditorSet.selectedLayer !== "ex") {
                return;
            }
            const seq = this.operationList.chart.createEventNodeSequence(
                this.type,
                `#${line.id}.ex.${EventType[this.type]}`,
            );
            this.operationList.do(
                new O.JudgeLineExtendENSChangeOperation(
                    line,
                    // @ts-expect-error
                    EventType[this.type],
                    seq as EventNodeSequence<string>,
                ),
            );
            // @ts-expect-error
            this.target = seq;
        }
    }

    // begin 以下朝生夕死，不配置不可读的状态。如果你觉得哪个应该是可读的，请提issue拷打杨哲思
    /**
     * 同样要 `declare`：基类构造函数里 `this.selectionManager = new SelectionManager()`，
     * 子类这条**没有初始化器**的声明会在之后把自有属性覆盖成 undefined
     * （`useDefineForClassFields`，target ES2022 的默认值），选中状态直接失效。
     */
    declare protected selectionManager: SelectionManager<
        EventStartNode<VT> | EventEndNode<VT> | "return"
    >;
    protected startingPoint: Coordinate;
    protected startingCanvasPoint: Coordinate;
    protected wasEditing: boolean;
    // private pointedValue: number; 这个不能用，在子类里面才声明它
}

const isReturn = (e: { target: any }) => e && e.target === "return";

/**
 * 与 `node` **背靠背**的那个节点（不看值）。
 *
 * 链是 `start₁ → end₁ → start₂ → end₂ …`：
 *   · 一段内部 `startₖ → endₖ` 之间隔着一整段时间，是"面对面"，**不绑**；
 *   · **交界处**的 `endₖ` 和 `startₖ₊₁` 同一时刻贴身站着，才是"背靠背"。
 *
 * 序列第一个 `start` 左边没有 `end`，配不上对，所以它永远没有伙伴。
 */
export function backToBackPartner(
    node: EventStartNode<number> | EventEndNode<number>,
): EventStartNode<number> | EventEndNode<number> | null {
    // 起点看左边、终点看右边：交界处的那一个
    const partner =
        node instanceof EventStartNode ? node.previous : node.next;

    if (!partner) return null;
    // HEAD / TAIL 是哨兵，不是真节点
    if (partner.type === NodeType.HEAD || partner.type === NodeType.TAIL) {
        return null;
    }

    return partner as EventStartNode<number> | EventEndNode<number>;
}

/**
 * 与 `node` **同值的背靠背**伙伴。
 *
 * 两者值相同就是一对同值绑定 —— 一起变紫、合并模式拖动时值一起变。
 *
 * 单独抽出来是为了能直接测（编辑器实例要 canvas / operationList，太重）。
 */
export function sameValuePartner(
    node: EventStartNode<number> | EventEndNode<number>,
): EventStartNode<number> | EventEndNode<number> | null {
    const partner = backToBackPartner(node);

    if (!partner) return null;
    if ((partner as EventStartNode<number>).value !== node.value) return null;

    return partner;
}

export class NumericEventCurveEditor extends EventSequenceEditor<number> {
    override readonly valueType = EventValueType.numeric;

    public pointedValue: number;

    /**
     * 横向视野平移（边缘滚动用）。
     *
     * 放在这里而不是基类：`valueRange` / `autoRangeEnabled` 是 `EventSequenceEditor`
     * 这一层的字段，基类上没有 —— 基类版本运行时会拿到 `undefined`，
     * 解构直接抛错、被 rAF 吞掉，表现成"横向完全不动"。
     *
     * `fraction` 是"屏幕宽度的几分之几/秒"，内部乘值域宽度。`autoRangeEnabled`
     * 开着时直接忽略（`adjust()` 每帧都会把值域重算回去）。
     *
     * 方向：`matrix` 里 `x = (value - median) * ratio`，值大在右。拖到**左**
     * 边缘要看到更小的值 → `median` 减小 → `fraction` 为负。
     */
    scrollViewX(fraction: number): void {
        if (this.autoRangeEnabled) return;

        const [min, max] = this.valueRange;
        const dx = (max - min) * fraction;

        this.valueRange = [min + dx, max + dx];

        // 和 `panBy` 一样：范围一变立刻重算吸附表
        this.refreshValueGrid();
    }

    /**
     * 按下时锁定的「这次拖动是否成对联动」。
     *
     * 不能在拖动过程中重算：值会被改成同一个数，原本不同值的邻居也会
     * 变成"同值"，把不该动的一起卷进来。
     */


    protected override isSameValueLinked(
        node: EventStartNode<number> | EventEndNode<number>,
    ): boolean {
        return sameValuePartner(node) !== null;
    }

    protected override scopeStartCanvas(): Coordinate {
        if (!this.scopeAnchor) return this.startingCanvasPoint;

        return new Coordinate(
            this.scopeAnchor.x,
            this.scopeAnchor.y - this.lastBeats,
        ).mul(this.matrix);
    }

    /** 局部视图：值网格 + 时间网格（密度跟着倍率走） */
    protected override paintMagnified(
        context: CanvasRenderingContext2D,
        scale: number,
        anchor: { x: number; y: number },
        size: number
    ): void {
        const half = size / 2;

        // `valueRatio` / `timeRatio` 已经含主视图的倍率，这里只要相对主视图
        // 再放大的那部分（局部恒比主视图高一档）
        const factor = scale / Math.max(1, this.magnifier.zoom);
        const unitX = this.valueRatio * factor;
        const unitT = this.timeRatio * factor;

        // 这个小窗口能装下的世界范围 = 下一步放大后主视图看到的范围
        const halfValue = unitX > 0 ? half / unitX : 0;
        const halfBeats = unitT > 0 ? half / unitT : 0;

        context.save();
        context.font = `${Math.max(9, Math.round(size * 0.075))}px system-ui, sans-serif`;
        context.textAlign = "left";
        context.textBaseline = "top";
        context.lineWidth = 1;

        /*
         * 局部视图 = 主视图的**下一档**，所以网格也按同一套 `chooseGridStep`
         * 往前推一档 —— 不另造十进步长，那样和主视图对不上。
         */
        const stepFactor =
            this.magnifier.localZoom / Math.max(1, this.magnifier.zoom);

        // ---------- 值网格（竖线，每根都标数值）----------
        const valueStep = chooseGridStep(
            this.currentValueGridStep > 0 ? this.currentValueGridStep : 1,
            stepFactor,
            lengthOf(this.valueRange),
        );
        const startValue =
            Math.ceil((anchor.x - halfValue) / valueStep) * valueStep;

        for (let value = startValue; value <= anchor.x + halfValue; value += valueStep) {
            const x = (value - anchor.x) * unitX;

            context.strokeStyle = "rgba(255, 170, 120, 0.35)";
            context.beginPath();
            context.moveTo(x, -half);
            context.lineTo(x, half);
            context.stroke();

            context.fillStyle = "rgba(255, 190, 140, 0.95)";
            context.fillText(
                formatGridValue(value, valueStep),
                Math.min(x + 2, half - 2),
                -half + 2
            );
        }

        // ---------- 时间网格（横线，每根都标数值）----------
        /*
         * 和主视图同一条公式：主视图一拍里有 `timeDivisor` 个小格，
         * 小窗是下一档（再细一倍）。漏掉 `timeDivisor` 的话密度会比
         * 主视图稀一大截，看起来"没跟上"。
         */
        const timeDivisor = this.parentEditorSet.timeDivisor;
        const timeStep =
            (this.timeGridInterval > 0 ? this.timeGridInterval : 1) /
            (timeDivisor * stepFactor);
        const startBeat =
            Math.ceil((anchor.y - halfBeats) / timeStep) * timeStep;

        for (let beat = startBeat; beat <= anchor.y + halfBeats; beat += timeStep) {
            // 和主画布同一个方向：拍数越大越靠上
            const y = -(beat - anchor.y) * unitT;

            context.strokeStyle = "rgba(140, 200, 255, 0.28)";
            context.beginPath();
            context.moveTo(-half, y);
            context.lineTo(half, y);
            context.stroke();

            // 拍数用带分数写：`2 1/4` 画成上下两行 + 一条横线
            const { whole, numerator, denominator } = splitBeats(
                beat,
                timeStep
            );

            context.fillStyle = "rgba(160, 210, 255, 0.95)";
            drawBeatLabel(
                context,
                -half + 2,
                Math.max(-half + 6, y),
                whole,
                numerator,
                denominator,
                Math.max(9, Math.round(size * 0.075))
            );
        }

        // ---------- 附近的节点 ----------
        /*
         * 这里**不**看"周边节点用过的值"（`adjust()` 里的那套并集），
         * 只用均匀网格 —— 局部视图是"看位置"，不是"看吸附点"。
         */
        const seq = this.selectedNode?.parentSeq;

        if (seq) {
            let node: any = seq.getNodeAt(anchor.y - halfBeats);

            for (let guard = 0; node && guard < 512; guard += 1) {
                // `getNodeAt` 可能直接给到 tail（没有 `time`），到头了
                if (!node.time) break;

                const beats = TC.toBeats(node.time);

                if (beats > anchor.y + halfBeats) break;

                if (Math.abs(node.value - anchor.x) <= halfValue) {
                    const x = (node.value - anchor.x) * unitX;
                    const y = -(beats - anchor.y) * unitT;
                    const isEnd = node instanceof EventEndNode;
                    const linked =
                        this.sameValueLinked && this.isSameValueLinked(node);

                    // 和主视图同一个 `paintNode`：同形状、同尺寸、同配色
                    this.paintNode(
                        context,
                        x - this.nodeWidth / 2,
                        y - this.nodeHeight / 2,
                        this.nodeWidth,
                        this.nodeHeight,
                        linked
                            ? NODE_LINKED_COLOR
                            : isEnd
                              ? NODE_END_COLOR
                              : NODE_START_COLOR,
                        isEnd ? Math.PI / 2 : -Math.PI / 2,
                        y,
                    );
                }

                node = node.next;
            }
        }

        // 拖动 ghost：小窗里也要有跟手的半透明副本（和主视图同一套）
        if (this.dragGhost && this.dragGhost.size > 0) {
            context.save();
            context.globalAlpha = 0.6;

            for (const [node, ghost] of this.dragGhost) {
                if (
                    Math.abs(ghost.value - anchor.x) > halfValue ||
                    Math.abs(ghost.beats - anchor.y) > halfBeats
                ) {
                    continue;
                }

                const x = (ghost.value - anchor.x) * unitX;
                const y = -(ghost.beats - anchor.y) * unitT;
                const isEnd = node instanceof EventEndNode;
                const linked =
                    this.sameValueLinked && this.isSameValueLinked(node as any);

                this.paintNode(
                    context,
                    x - this.nodeWidth / 2,
                    y - this.nodeHeight / 2,
                    this.nodeWidth,
                    this.nodeHeight,
                    linked
                        ? NODE_LINKED_COLOR
                        : isEnd
                          ? NODE_END_COLOR
                          : NODE_START_COLOR,
                    isEnd ? Math.PI / 2 : -Math.PI / 2,
                    y,
                );
            }

            context.restore();
        }

        context.restore();

        /*
         * 指针位置：画成**绿色半透明小球**，不要长得像节点 ——
         * 否则会和"被按住的节点"混淆。半径跟小窗尺寸走（两个编辑器一致）。
         */
        context.fillStyle = "rgba(80, 220, 140, 0.45)";
        context.beginPath();
        context.arc(0, 0, Math.max(5, size * 0.05), 0, Math.PI * 2);
        context.fill();
    }

    attachableValues: number[] = [];

    valueRatio: number;
    valueGridColor = "rgb(255, 170, 120)";
    valueRange: readonly [number, number];

    valueGridInterval: number | undefined;

    constructor(
        type: Exclude<EventType, EventType.text | EventType.color>,

        canvas: HTMLCanvasElement,
        clippingRect: LTWH,
        operationList: O.OperationList,
        parentEditorSet: EventSequenceEditors,
    ) {
        super(type, canvas, clippingRect, operationList, parentEditorSet);

        const config = eventTypeMap[type];
        this.valueRange = config.valueRange;
        this.valueRatio = this.innerWidth / lengthOf(this.valueRange);
        this.attachableValues = generateAttachable(
            [config.valueGridSpan, 0],
            this.valueRange,
        );
        this.baseValueGridStep = config.valueGridSpan;

        this.updateMatrix();
    }

    /**
     * 桌面 D / A：放大 / 缩小一级（没有按住时用当前选中的节点）。
     */
    override stepZoom(delta: number): void {
        if (!this.magnifier.anchor && this.selectedNode) {
            this.focusMagnifier();
        }

        if (!this.magnifier.anchor) return;

        this.magnifier.step(delta);
        this.animateZoom();
        this.redrawParent();
    }

    /** 按住节点 → 定住放大镜中心（局部视图 + 主视图锚点） */
    protected override focusMagnifier(): void {
        const node = this.selectedNode;

        if (!node) {
            this.zoomAnchor = null;
            this.zoomPointer = null;
            this.magnifier.reset();

            return;
        }

        const anchor = {
            x: node.value as number,
            y: TC.toBeats(node.time),
        };

        /*
         * 主视图的锚点**锁在按下那一刻**（放大后视野固定，拖动时只有节点动）。
         * 局部视图靠 `magnifier.anchor` 跟手，两者分开。
         */
        this.zoomAnchor = anchor;
        this.zoomPointer = this.canvasPoint
            ? { x: this.canvasPoint.x, y: this.canvasPoint.y }
            : null;

        this.magnifier.focus(
            anchor,
            // 手指位置决定局部视图放哪一角（别被挡住）
            this.canvasPoint,
        );
    }

    /**
     * 相对拍数 → 屏幕 y。
     *
     * 数值曲线有放大镜，网格必须和节点走同一个矩阵；基类（含总览）用不到。
     */
    protected override beatToY(relativeBeats: number): number {
        return new Coordinate(0, relativeBeats).mul(this.matrix).y;
    }

    override updateMatrix(): void {
        super.updateMatrix();

        // 放大镜：只临时乘倍率，不改用户设置的 timeSpan / valueRange
        const zoom = this.magnifier.zooming ? this.magnifier.zoom : 1;

        // 扩展：值维度
        this.valueRatio = (this.innerWidth * zoom) / lengthOf(this.valueRange);
        this.timeRatio = (this.innerHeight * zoom) / this.timeSpan;

        /*
         * 缩放中心和它在屏幕上的落点**都锁在按下那一刻**（`zoomAnchor` /
         * `zoomPointer`）。
         *
         * 这样放大后视野是**固定**的：拖动节点时它按世界坐标移动（跟手），
         * 网格不动。若改成实时（`magnifier.anchor` / `magnifier.pointer`），
         * 视野会跟着节点跑，看起来"节点和网格都在动"。
         */
        const anchor = this.magnifier.zooming ? this.zoomAnchor : null;

        /*
         * **context 只 translate 到原点**（`initContext` 已设好，这里不再动）。
         * 缩放偏移全部进 `matrix` —— 这样网格和节点共用同一个换算入口，
         * 不会出现"网格铺在原点、节点被搬走"的错位。
         */
        if (anchor) {
            const pointer = this.zoomPointer ?? { x: 0, y: 0 };

            this.matrix = identity
                .translate(pointer.x, pointer.y)
                .scale(this.valueRatio, -this.timeRatio)
                .translate(-anchor.x, -(anchor.y - this.lastBeats));
        } else {
            this.matrix = identity
                .scale(this.valueRatio, -this.timeRatio)
                .translate(
                    -medianOf(this.valueRange),
                    -this.timeSpan * this.timeBasis,
                );
        }

        this.matrixInverted = this.matrix.invert();
    }
    override drawCoordination(beats: number): void {
        super.drawCoordination(beats);
        // 扩展：吸附线
        const { context, attachableValues } = this;
        context.save();
        context.fillStyle = this.gridColor;
        context.font = `${scaleFont(16, this.logicalWidth)}px phigros`;

        context.textAlign = "center";
        context.strokeStyle = this.valueGridColor;
        context.lineWidth = 1;
        /*
         * 竖线贯穿整屏：context 原点就在内容区中心，`±height/2` 就是屏幕上下
         * 边缘。放大偏移只在 `matrix` 里（影响横坐标），纵向不受影响。
         */
        const height = this.clippingRect[3];
        const top = -height / 2;
        const bottom = height / 2;
        const textPosY = top + this.padding;
        context.fillStyle = this.valueGridColor;

        const len = attachableValues.length;
        const useDifferentPos = len > 12;
        const median = medianOf(this.valueRange);
        for (let i = 0; i < len; i++) {
            const value = attachableValues[i];
            const positionX = this.matrix.xmul(value, 0);
            drawLine(context, positionX, top, positionX, bottom);
            const posY =
                useDifferentPos && i % 2 == 1 ? textPosY + 16 : textPosY;
            // 标签也过一遍 `roundValue`：`5.500000000000001` 直接写出来太丑
            context.fillText(roundValue(value) + "", positionX, posY);
        }
        context.restore();
    }

    moveHandler(event: PointerEvent) {
        const canvasCoord = (this.canvasPoint = getCanvasCoordFromEvent(
            event,
            this.canvas,
            this.elementMatrixInverted,
            this.canvasMatrixInverted,
        ));

        // 边缘自动滚动：指针停在上下 1/6 就持续滚（和拖动并行）
        this.parentEditorSet.updateEdgeScroll(event);

        this.applyDragAt(canvasCoord);
    }

    /**
     * 指针 → 世界 → 吸附 → 提交操作。
     *
     * 拖动和**边缘自动滚动**共用：滚动时视野变了，得按同一个 `canvasPoint`
     * 重新算一次，节点才会一直待在手指下面。
     */
    applyDragAt(canvasCoord: Coordinate): void {
        const parentEditorSet = this.parentEditorSet;
        const timeDivisor = parentEditorSet.timeDivisor;

        /*
         * 用**实时**的矩阵逆。
         *
         * 不能快照：放大动画里 `valueRatio` / `timeRatio` 每帧都在变，快照会
         * 过期 → 手指位置算偏。锚点固定在 `zoomAnchor`，矩阵不依赖输入，
         * 所以实时也不会形成反馈闭环。
         */
        const { x: value, y: beats } = canvasCoord.mul(this.matrixInverted);
        this.pointedValue = computeAttach(this.attachableValues, value);

        const accurateBeats = beats + this.lastBeats;
        let pointedBeats = Math.floor(accurateBeats);
        let beatFraction = Math.round(
            (accurateBeats - pointedBeats) * timeDivisor,
        );
        if (beatFraction === timeDivisor) {
            pointedBeats += 1;
            beatFraction = 0;
        }
        this.pointedTime = [pointedBeats, beatFraction, timeDivisor];

        /*
         * 局部视图的中心用**原始指针**（未吸附）。
         *
         * 这样小窗里：绿球在中心 = 手指位置，节点画在它**吸附后**的偏移处
         * —— 才看得出"会落在哪一格"。传吸附后的值，两者就永远重合。
         *
         * 主视图不受影响：它用的是按下时锁定的 `zoomAnchor`。
         */
        this.magnifier.track({ x: value, y: accurateBeats }, this.canvasPoint);

        switch (this.state) {
            case EventCurveEditorState.selecting: {
                /*
                 * 只更新预览，**不提交** —— 松手时 `commitDrag` 一次性发操作。
                 *
                 * 每帧提交的话撤销栈里会塞几百条，撤销一次只挪一像素。
                 */
                this.updateDragGhost();
                this.draw(this.lastBeats);
            }
        }
    }

    /**
     * 把当前指针位置换算成 ghost（预览位置），不碰真实数据。
     *
     * 多选时每个节点 = **自己的起点** + 同一个偏移；背靠背的交界伙伴
     * 时刻也跟着走（KPA 序列稠密，改时刻的操作本来就一次移这一对）。
     * 开了合并（紫节点）模式且两边同值时，伙伴的值也一起变。
     */
    private updateDragGhost(): void {
        const selected = this.selectedNode as EventStartNode<any> | null;

        if (!selected) {
            this.dragGhost = null;

            return;
        }

        const base = this.dragGroupStart?.get(selected) ?? {
            value: this.pointedValue,
            beats: TC.toBeats(selected.time),
        };
        const deltaValue = this.pointedValue - base.value;
        const deltaBeats = this.pointedTime
            ? TC.toBeats(this.pointedTime) - base.beats
            : 0;

        const ghost = new Map<
            EventStartNode<any>,
            { value: number; beats: number }
        >();
        const entries = this.dragGroupStart ?? new Map([[selected, base]]);

        for (const [node, start] of entries) {
            ghost.set(node, {
                value: start.value + deltaValue,
                beats: start.beats + deltaBeats,
            });
        }

        // 拖的是集合里的结束节点时它本身不在 group（group 只装开始节点），
        // 预览也得把它带上，否则看起来只有被多选的节点在动
        if (!ghost.has(selected)) {
            ghost.set(selected, {
                value: base.value + deltaValue,
                beats: base.beats + deltaBeats,
            });
        }

        /*
         * 背靠背的交界伙伴：**时刻永远跟着被拖节点走**。
         *
         * KPA 序列是稠密的，交界处的 `endₖ` 与 `startₖ₊₁` 共享同一时刻；
         * 提交时 `EventNodesBatchTimeChangeOperation` 按 `getEndStart` 取这一对
         * 一起平移 —— 无论开没开合并模式，伙伴的时刻都会变。预览必须如实
         * 画出来，否则松手时伙伴会突然跳到新时刻。
         *
         * 只有合并（紫节点）模式且两边同值时，伙伴的**值**才跟着变
         * （`sameValuePartner`）。伙伴不单独产生改时刻的操作：一个操作本来
         * 就改这一对的两个节点，没有只改一个的原语；提交时只有真正被拖的
         * 那批带 `targetBeats`。
         */
        for (const node of [...ghost.keys()]) {
            const partner = backToBackPartner(node as any);

            if (!partner || ghost.has(partner as any)) continue;

            const target = ghost.get(node)!;
            const linked =
                this.sameValueLinked &&
                sameValuePartner(node as any) === partner;

            ghost.set(partner as EventStartNode<any>, {
                value: linked
                    ? target.value
                    : ((partner as any).value as number),
                beats: target.beats,
            });
        }

        /*
         * 和 `EventNodesBatchTimeChangeOperation` 用同一套校验：
         * **点与点** —— 目标时刻上有没有"不跟着走"的 start 节点。
         *
         * 不通过就不画 ghost，也不产生操作（松手时 `dragGhost` 为 null 直接返回）。
         * 这样预览和实际行为一致：看见能落，松手就一定落得下去。
         */
        const movingNodes = new Set([...ghost.keys()]);

        for (const [node, target] of ghost) {
            // 时刻没动的节点（同值伙伴）不参与位置冲突
            if (Math.abs(target.beats - TC.toBeats(node.time)) < 1e-9) continue;

            let cursor: any = this.target?.head?.next ?? null;

            while (cursor && cursor.type !== NodeType.TAIL) {
                if (
                    cursor instanceof EventStartNode &&
                    !movingNodes.has(cursor) &&
                    cursor !== node &&
                    !cursor.isLastStart() &&
                    Math.abs(TC.toBeats(cursor.time) - target.beats) < 1e-9
                ) {
                    // 目标时刻撞上一个不会移动的 start
                    this.dragGhost = null;

                    return;
                }

                cursor = cursor.next?.next ?? null;
            }
        }

        this.dragGhost = ghost;
    }

    /**
     * 拖到垃圾桶上松手：删掉这批，而不是落位置。
     *
     * 和"点一下桶"同一个删除入口（`MultiNodeDeleteOperation`，背靠背成对删）。
     * 删完必须把 `dragGhost` / `dragGroupStart` / `selectedNode` 一起清掉 ——
     * 留着 `selectedNode` 指向已脱离序列的节点，后面 `updateDragGhost` 还会
     * 拿它算出一份 ghost 画出来。
     */
    private dropToTrash(): void {
        const ghost = this.dragGhost;
        const nodes = ghost && ghost.size > 0
            ? [...ghost.keys()]
            : [...this.nodesSelection];

        this.dragGhost = null;
        this.dragGroupStart = null;

        if (nodes.length === 0) return;

        this.operationList.do(new O.MultiNodeDeleteOperation(nodes));

        this.nodesSelection.clear();
        this.selectedNode = null;

        this.dispatchEvent(new KPANodeSelectedEvent(null as any));
        this.dispatchEvent(
            new KPANodeScopeselectedEvent(this.nodesSelection as any),
        );
    }

    /**
     * 松手：把 ghost 一次性落成操作。
     *
     * 按**时间倒序**提交 —— 时刻操作会改序列结构，从前往后的话后面那些
     * 目标时刻会算到已经被挪动过的树上。
     */
    private commitDrag(): void {
        const ghost = this.dragGhost;
        const primary = this.selectedNode as EventStartNode<any> | null;
        const group = this.dragGroupStart;

        this.dragGhost = null;
        this.dragGroupStart = null;

        if (!ghost || ghost.size === 0) return;

        /*
         * 只有「真正被拖的那批」才动时刻。
         *
         * 背靠背的伙伴是被 `updateDragGhost` 顺手塞进来的 —— 它的时刻本来就会
         * 跟着被拖节点的那一对一起被 `getEndStart` 移走，不能再单独发一条改
         * 时刻的操作（一个操作本来就改两个节点，没有只改一个的原语）。
         * 它只在合并模式下同值时跟着改值。
         */
        const movable =
            group && group.size > 1
                ? new Set(group.keys())
                : new Set(primary ? [primary] : []);

        const entries = [...ghost]
            .filter(([node, target]) => {
                const nodeValue = (node as any).value;
                const valueChanged = target.value !== nodeValue;
                const timeChanged =
                    movable.has(node as EventStartNode<any>) &&
                    Math.abs(target.beats - TC.toBeats((node as any).time)) >=
                        1e-9;

                return valueChanged || timeChanged;
            })
            .sort((a, b) => b[1].beats - a[1].beats);
        const items: O.MultiNodeDragEntry[] = entries.map(([node, target]) => ({
            node: node as EventStartNode<any>,
            value: target.value,
            // 只有真正被拖的那批才动时刻；背靠背的伙伴只跟值。
            ...(movable.has(node as EventStartNode<any>)
                ? { targetBeats: target.beats }
                : {}),
        }));

        if (items.length > 0) {
            this.operationList.do(new O.MultiNodeDragOperation(items));
        }
    }
    downHandler(event: PointerEvent) {
        // 所有的数值性事件，包括X/Y缩放，都一定存在
        const canvasCoord = (this.canvasPoint = getCanvasCoordFromEvent(
            event,
            this.canvas,
            this.elementMatrixInverted,
            this.canvasMatrixInverted,
        ));

        const coord = canvasCoord.mul(this.matrixInverted);
        if (isReturn(this.selectionManager.click(canvasCoord))) {
            this.parentEditorSet.returnToGeneralActively();
            return;
        } else if (!this.target) {
            this.createTarget();
        }
        // console.log("ECECoord:" , [x, y])
        switch (this.state) {
            case EventCurveEditorState.select:
            case EventCurveEditorState.selecting:
                const snode = this.selectionManager.click(canvasCoord);
                this.state = !snode
                    ? EventCurveEditorState.select
                    : EventCurveEditorState.selecting;
                this.dragGroupStart = null;

                if (snode && snode.target instanceof EventNode) {
                    this.selectedNode = snode.target;

                    /*
                     * 多选联动：按下的节点属于框选集合 → 整批一起拖。
                     * 记每个节点**自己的**起点值，之后加同一个偏移。
                     *
                     * `nodesSelection` 只装开始节点，所以拖**结束节点**时不能
                     * 直接 `has` —— 要看它配对的开始节点在不在集合里。
                     *
                     * 拖动的是结束节点时，它在**同一时刻**配对的开始节点是
                     * `next`（背靠背的下一段 start），不是 `previous`（那是
                     * 同一段对面的 start，不同时刻）。
                     */
                    const endNext =
                        this.selectedNode instanceof EventEndNode
                            ? (this.selectedNode as EventEndNode<any>).next
                            : null;
                    const owner =
                        this.selectedNode instanceof EventStartNode
                            ? this.selectedNode
                            : endNext instanceof EventStartNode
                              ? endNext
                              : null;

                    this.dragGroupStart =
                        this.nodesSelection.size > 1 &&
                        owner instanceof EventStartNode &&
                        this.nodesSelection.has(owner as any)
                            ? (new Map(
                                  [...this.nodesSelection].map((node) => [
                                      node,
                                      {
                                          value: (node as any).value as number,
                                          beats: TC.toBeats((node as any).time),
                                      },
                                  ]),
                              ) as any)
                            : null;
                    /*
                     * 紫节点伙伴不放进 `dragGroupStart` —— 放进去了松手时会
                     * 给它也带上 `targetBeats`（时刻跟着动）。伙伴只在
                     * `updateDragGhost` 里按同值背靠背补值，提交时只改值。
                     *
                     * 背靠背联动**不在这里缓存**。
                     *
                     * 以前这里算一次 `linkedDrag` 存着，拖动过程只看那个标记 ——
                     * 但它只在 `mouseDown` 的这条分支里重置，触摸拖动或从别的
                     * 状态进来时会残留上一轮的 `true`，表现是"没开绑定也一直
                     * 带着伙伴"。现在每帧由 `updateDragGhost` 直接看
                     * `sameValueLinked`，开关关着就绝不算伙伴。
                     */
                    // 放大镜以这个节点为中心（松手才收起）
                    this.focusMagnifier();
                    // 按住不动也要把局部视图画出来，不等下一次 move
                    this.redrawParent();
                    this.dispatchEvent(
                        new KPANodeSelectedEvent(this.selectedNode),
                    );
                }
                // console.log(EventCurveEditorState[this.state])
                this.wasEditing = false;
                break;
            case EventCurveEditorState.edit:
                // 触屏没有悬停 move，单点一下也得按这次按下的位置重采
                this.applyDragAt(canvasCoord);
                // 按下只起预览，松手才落子（和音符画布一致）
                this.beginPreview();
                break;
            case EventCurveEditorState.selectScope:
                this.startingPoint = coord;
                this.startingCanvasPoint = canvasCoord;
                this.scopeAnchor = {
                    x: coord.x,
                    y: coord.y + this.lastBeats,
                };
                this.state = EventCurveEditorState.selectingScope;
                break;
        }
    }
    upHandler(event: PointerEvent) {
        // 边缘滚动只在拖动期间有效
        this.parentEditorSet.stopEdgeScroll();

        if (this.dropToTrashOnRelease) {
            this.dropToTrashOnRelease = false;
            this.dropToTrash();
        } else if (this.state === EventCurveEditorState.selecting) {
            // 松手：把这次拖动一次性落成操作（拖动期间只有 ghost 预览）
            this.commitDrag();
        }

        const canvasCoord = (this.canvasPoint = getCanvasCoordFromEvent(
            event,
            this.canvas,
            this.elementMatrixInverted,
            this.canvasMatrixInverted,
        ));
        switch (this.state) {
            case EventCurveEditorState.selecting:
                if (!this.wasEditing) {
                    this.state = EventCurveEditorState.select;
                } else if (this.transientModeReturn !== null) {
                    // 文本 / 颜色编辑器在按下时直接落子（没有预览 ghost），
                    // 单次放置完成后也要在这里回到原模式，不能停在放置态。
                    this.state = this.transientModeReturn;
                    this.transientModeReturn = null;
                } else {
                    this.state = EventCurveEditorState.edit;
                }
                break;
            case EventCurveEditorState.selectingScope:
                const start = this.scopeStartCanvas();
                const [sx, ex] = [start.x, canvasCoord.x].sort(
                    (a, b) => a - b,
                );
                const [sy, ey] = [start.y, canvasCoord.y].sort(
                    (a, b) => a - b,
                );
                this.scopeAnchor = null;
                const array = this.selectionManager.selectScope(sy, sx, ey, ex);
                // console.log("Arr", array);
                // console.log(sx, sy, ex, ey)
                const nodes = array
                    .map((x) => x.target)
                    .filter((x) => x instanceof EventStartNode);
                // console.log(nodes);
                switch (this.selectState) {
                    case SelectState.extend:
                        this.nodesSelection = this.nodesSelection.union(
                            new Set(nodes),
                        );
                        break;
                    case SelectState.replace:
                        this.nodesSelection = new Set(nodes);
                        break;
                    case SelectState.exclude:
                        this.nodesSelection = this.nodesSelection.difference(
                            new Set(nodes),
                        );
                        break;
                }
                this.nodesSelection = new Set(
                    [...this.nodesSelection].filter(
                        (note: EventStartNode<any>) => !!note.parentSeq,
                    ),
                );
                // console.log("bp")
                if (this.nodesSelection.size !== 0) {
                    this.dispatchEvent(
                        new KPANodeScopeselectedEvent(this.nodesSelection),
                    );
                }
                if (this.transientModeReturn !== null) {
                    this.state = this.transientModeReturn;
                    this.transientModeReturn = null;
                } else {
                    this.state = EventCurveEditorState.selectScope;
                }
                break;
            default:
                this.state = EventCurveEditorState.select;
        }
    }
    calculatePos(
        beats: number,
        node: EventStartNode<number> | EventEndNode<number>,
        seqIndex: number,
    ): [number, number] {
        /*
         * 节点本体**始终画在它的真实位置**。
         *
         * 拖动预览交给 `drawPreviewMarker`（和粘贴预览同一套）：那里按
         * `dragGhost` 画半透明副本。在这里改坐标的话，节点会被画两遍 ——
         * 一遍在目标位置、一遍在预览层，看着是一实一虚叠在一起。
         */
        const pos = new Coordinate(
            node.value,
            TC.toBeats(node.time) - beats,
        ).mul(this.matrix);
        this.valuesInFrame.push(node.value);
        return [pos.x, pos.y];
    }
    /**
     *
     * @param context
     * @param startNode
     * @param endNode
     * @param startXY Canvas坐标
     * @param endXY Canvas坐标
     * @returns
     */
    strokeCurve(
        context: CanvasRenderingContext2D,
        startNode: NonLastStartNode<number>,
        endNode: EventEndNode<number>,
        startXY: [number, number],
        endXY: [number, number],
        beats: number,
    ): void {
        const evaluator = startNode.evaluator;
        if (evaluator instanceof EasedEvaluator) {
            const easing = evaluator.easing;
            if (easing instanceof NormalEasing) {
                if (easing === linearEasing) {
                    // 这个横竖都一样
                    drawLine(
                        context,
                        startXY[0],
                        startXY[1],
                        endXY[0],
                        endXY[1],
                    );
                    return;
                } else if (easing === fixedEasing) {
                    // 这里的话，如果要用回KPA1的横版，可能需要修改代码
                    this.strokeForFixedEasing(context, startXY, endXY);
                    return;
                }
            } else if (easing instanceof BezierEasing) {
                drawBezierCurve(
                    context,
                    startXY,
                    endXY,
                    [easing.cp1[1], easing.cp1[0]],
                    [easing.cp2[1], easing.cp2[0]],
                );
                return;
            }
        }
        // 以上选项都不行的话只能插值了
        this.strokeGeneralCurve(
            context,
            startNode,
            endNode,
            startXY,
            endXY,
            beats,
        );
    }
    strokeForFixedEasing(
        context: CanvasRenderingContext2D,
        startXY: [number, number],
        endXY: [number, number],
    ): void {
        drawLine(context, startXY[0], startXY[1], startXY[0], endXY[1]);
    }
    strokeGeneralCurve(
        context: CanvasRenderingContext2D,
        startNode: EventStartNode<number>,
        endNode: EventEndNode<number>,
        startXY: [number, number],
        endXY: [number, number],
        beats: number,
    ): void {
        const INTERPOLATION_STEP = 0.0125;
        const startBeats = TC.toBeats(startNode.time);
        const endBeats = TC.toBeats(endNode.time);
        const [startX, startY] = startXY;
        const [endX, endY] = endXY;
        /** endXY之前的点的个数 */
        const pointCount = Math.ceil(
            (endBeats - startBeats) / INTERPOLATION_STEP,
        );
        context.beginPath();
        context.moveTo(startX, startY);
        for (let i = 1; i < pointCount; i++) {
            const curBeats = startBeats + i * INTERPOLATION_STEP;
            const { x, y } = new Coordinate(
                startNode.getValueAt(curBeats),
                curBeats - beats,
            ).mul(this.matrix);
            context.lineTo(x, y);
        }
        context.lineTo(endX, endY);
        context.stroke();
    }
    override strokeLastLineSegment(
        context: CanvasRenderingContext2D,
        startNode: EventStartNode<number>,
        startXY: [number, number],
    ): void {
        drawLine(
            context,
            startXY[0],
            startXY[1],
            startXY[0],
            -this.logicalHeight,
        );
    }
    override draw(beats?: number): void {
        /*
         * **先重算吸附表，再画。**
         *
         * `adjust` 原来在 `super.draw` 之后：平移视图（`valueRange` 变了）
         * 之后这一帧画的还是**上一帧的表** —— 负半轴刚露出来的那一帧整段
         * 没有吸附线。
         *
         * 这里用的是**上一帧**收集到的 `valuesInFrame`（并集那一路），网格
         * 范围本身按当前 `valueRange` 算，不受影响。
         */
        this.adjust(this.valuesInFrame);
        this.valuesInFrame = []; // 重置，`super.draw` 里重新收集

        if (this.valueGridInterval) {
            this.attachableValues = generateAttachable(
                [this.valueGridInterval, 0],
                this.valueRange,
            );
        }

        super.draw(beats);
    }

    /**
     * 当前生效的值网格步长。
     *
     * 局部视图要用它标每根线的数值 —— 它可能已经被放大镜细分过，
     * 和 `eventTypeMap[type].valueGridSpan` 不是一回事。
     */
    protected currentValueGridStep = 1;

    /**
     * **1x 时**的值网格步长。
     *
     * 拖动 / 放大期间保持不变（`adjust` 里 `liveView` 分支跳过重算），
     * 免得网格跟着手指一跳一跳；`currentValueGridStep` 是它按倍率细分后的
     * 实际显示值。
     */
    protected baseValueGridStep = 1;

    /**
     * 正在轴向横向拖动（外层 `panBy` 设置）。
     *
     * 这时视野每帧都在变，`attachableValues` 必须无条件重算。
     */
    xPanning = false;

    /**
     * 只按**当前** `valueRange` 重算吸附表（不碰 autoRange / 步长分配）。
     *
     * 视野一移动就调它 —— 不能等 `draw` 里的 `adjust`：`adjust` 有若干
     * 早退分支（`state`、`liveView`、节点值分布），任何一个不满足就整段跳过，
     * 吸附表于是停在旧范围上。`panBy` / `scrollViewX` 改完 `valueRange`
     * 立刻调这里，才是"勤劳重算"。
     */
    refreshValueGrid(): void {
        const valueGridSpan = this.baseValueGridStep;
        const step = this.magnifier.active
            ? chooseGridStep(
                  valueGridSpan,
                  this.magnifier.zoom,
                  lengthOf(this.valueRange),
              )
            : valueGridSpan;

        this.currentValueGridStep = step;
        this.attachableValues = generateAttachable(
            [step, 0],
            this.valueRange,
        );
    }

    adjust(values: number[]): void {
        /*
         * 放大 / 横向拖动时视野每帧都在变，必须**无条件**重算 attachable。
         *
         * 注意 `state` 那条早退也要让路：按住节点时 `state` 是 `selecting`
         * （不是 `select`），排在前面的 `return` 会让这里永远跑不到 ——
         * `currentValueGridStep` 就停在初始值 1，局部视图于是一片密线。
         */
        const liveView = this.magnifier.active || this.xPanning;

        if (this.state !== EventCurveEditorState.select && !liveView) {
            return;
        }

        const valueRange = this.valueRange;
        const distinctValueCount = new Set(values).size;

        if (
            !liveView &&
            distinctValueCount < 2 &&
            valueRange[0] < values[0] &&
            values[0] < valueRange[1]
        ) {
            return;
        }
        // 放大 / 横向拖动期间关掉 autoRange，否则视野会被"数据"拽回去
        if (this.autoRangeEnabled && !liveView) {
            const sorted = values.sort((a, b) => a - b);
            const lengthOfValue = lengthOf(valueRange);
            // 如果上四分位数超出了valueRange，则扩大valueRange右边界valueRange长度的一半。
            // 如果上四分位数不及valueRange的2/3处位置，则缩小valueRange右边界valueRange长度的一半。
            // 下四分位数同理
            const upper = getPercentile(sorted, 0.95);
            const lower = getPercentile(sorted, 0.05);
            const pos1Third = percentileOf(valueRange, 0.34);
            const pos2Third = percentileOf(valueRange, 0.66);
            const range: [number, number] = [...this.valueRange];
            if (upper > valueRange[1]) {
                range[1] = valueRange[1] + lengthOfValue / 2;
            } else if (upper < pos2Third) {
                range[1] = valueRange[1] - lengthOfValue / 3;
            }
            if (lower < valueRange[0]) {
                range[0] = valueRange[0] - lengthOfValue / 2;
            } else if (lower > pos1Third) {
                range[0] = valueRange[0] + lengthOfValue / 3;
            }
            this.valueRange = range;
        }

        // 计算合适的valueGridSpan
        // 根据这个值能够整除多少个值。

        const baseGridSpan = eventTypeMap[this.type]!.valueGridSpan;

        /*
         * 拖动 / 放大期间**不重新分配**步长。
         *
         * 拖动过程中节点值每帧都变（6 → 5.5 → 5.3…），跟着它重算会挑出
         * 1.1、0.7333… 这种诡异的间隔，网格线一帧一变。用户在拖的时候关心的
         * 是"落在哪根线上"，不是"网格该多密"，所以沿用静止时的步长。
         */
        if (!liveView) {
            this.baseValueGridStep = this.valueGridInterval
                ? this.valueGridInterval
                : pickValueGridSpan(
                      values,
                      baseGridSpan,
                      lengthOf(this.valueRange),
                  );
        }

        const valueGridSpan = this.baseValueGridStep;
        /*
         * 放大时按倍率细分（`chooseGridStep` 里有条数上下限和整数约束）。
         * 只在 1x 算出来的步长基础上细分，不叠加 —— 否则松手再放大两份，
         * 会越分越细。
         */
        const step = this.magnifier.active
            ? chooseGridStep(
                  valueGridSpan,
                  this.magnifier.zoom,
                  lengthOf(this.valueRange),
              )
            : valueGridSpan;

        this.currentValueGridStep = step;

        if (distinctValueCount > 10) {
            this.attachableValues = generateAttachable(
                [step, 0],
                this.valueRange,
            );
        } else {
            this.attachableValues = Array.from(
                new Set([
                    ...generateAttachable([step, 0], this.valueRange),
                    ...values,
                ]),
            ).sort((a, b) => a - b);
        }

    }

    /** 这一帧收集到的值（`adjust` 的并集那一路用）；必须初始化，`draw` 第一帧就会读它 */
    protected valuesInFrame: number[] = [];

    /** [value, time] -> [x, y] */
    protected matrix: Matrix33;
    /** [x, y] -> [value, time] */
    protected matrixInverted: Matrix33;
}

export class TextEventSequenceEditor extends EventSequenceEditor<string> {
    override readonly valueType = EventValueType.text;
    constructor(
        type: EventType.text | EventType.video,
        canvas: HTMLCanvasElement,
        clippingRect: LTWH,
        operationList: O.OperationList,
        parentEditorSet: EventSequenceEditors,
    ) {
        super(type, canvas, clippingRect, operationList, parentEditorSet);
        this.updateMatrix();
    }
    private syncPointedTime(coord: Coordinate): void {
        const timeDivisor = this.parentEditorSet.timeDivisor;

        const offsetBeats =
            (this.innerHeight * this.timeBasis - coord.y) /
            (this.timeGridInterval * this.timeRatio); // 颜色事件编辑器没有第三层矩阵，因为没有值维度

        const accurateBeats = offsetBeats + this.lastBeats;
        let pointedBeats = Math.floor(accurateBeats);
        let beatFraction = Math.round(
            (accurateBeats - pointedBeats) * timeDivisor,
        );
        if (beatFraction === timeDivisor) {
            pointedBeats += 1;
            beatFraction = 0;
        }
        this.pointedTime = [
            pointedBeats,
            beatFraction,
            this.parentEditorSet.timeDivisor,
        ];
    }

    override moveHandler(event: PointerEvent): void {
        const coord = (this.canvasPoint = getCanvasCoordFromEvent(
            event,
            this.canvas,
            this.elementMatrixInverted,
            this.canvasMatrixInverted,
        ));

        this.syncPointedTime(coord);

        switch (this.state) {
            case EventCurveEditorState.selecting:
                // console.log("det")
                this.operationList.do(
                    new O.EventNodePairTimeChangeOperation(
                        this.selectedNode,
                        this.pointedTime,
                    ),
                );
        }
    }

    downHandler(event: PointerEvent) {
        const canvasCoord = (this.canvasPoint = getCanvasCoordFromEvent(
            event,
            this.canvas,
            this.elementMatrixInverted,
            this.canvasMatrixInverted,
        ));
        if (isReturn(this.selectionManager.click(canvasCoord))) {
            this.parentEditorSet.returnToGeneralActively();
            return;
        }
        if (!this.target) {
            this.createTarget();
            return;
        }
        // console.log("ECECoord:" , [x, y])
        switch (this.state) {
            case EventCurveEditorState.select:
            case EventCurveEditorState.selecting:
                const snode = this.selectionManager.click(canvasCoord);
                this.state = !snode
                    ? EventCurveEditorState.select
                    : EventCurveEditorState.selecting;
                if (snode && snode.target instanceof EventNode) {
                    this.selectedNode = snode.target;
                    this.dispatchEvent(
                        new KPANodeSelectedEvent(this.selectedNode),
                    );
                }
                // console.log(EventCurveEditorState[this.state])
                this.wasEditing = false;
                break;
            case EventCurveEditorState.edit:
                // 触屏单点没有 move，先按这次按下的位置重采时间
                this.syncPointedTime(canvasCoord);
                this.placeNode(null);
                this.state = EventCurveEditorState.selecting;
                this.wasEditing = true;
                break;
            case EventCurveEditorState.selectScope:
                this.startingCanvasPoint = canvasCoord;
                this.scopeAnchor = {
                    x: canvasCoord.x,
                    y:
                        (this.innerHeight * this.timeBasis - canvasCoord.y) /
                            this.timeRatio +
                        this.lastBeats,
                };
                this.state = EventCurveEditorState.selectingScope;
                break;
        }
    }

    upHandler(event: PointerEvent) {
        // 边缘滚动只在拖动期间有效
        this.parentEditorSet.stopEdgeScroll();

        // 这个方法和上面那个数值事件编辑器其实是一样的
        const canvasCoord = (this.canvasPoint = getCanvasCoordFromEvent(
            event,
            this.canvas,
            this.elementMatrixInverted,
            this.canvasMatrixInverted,
        ));
        switch (this.state) {
            case EventCurveEditorState.selecting:
                if (!this.wasEditing) {
                    this.state = EventCurveEditorState.select;
                } else if (this.transientModeReturn !== null) {
                    // 文本 / 颜色编辑器在按下时直接落子（没有预览 ghost），
                    // 单次放置完成后也要在这里回到原模式，不能停在放置态。
                    this.state = this.transientModeReturn;
                    this.transientModeReturn = null;
                } else {
                    this.state = EventCurveEditorState.edit;
                }
                break;
            case EventCurveEditorState.selectingScope:
                const start = this.scopeStartCanvas();
                const [sx, ex] = [start.x, canvasCoord.x].sort(
                    (a, b) => a - b,
                );
                const [sy, ey] = [start.y, canvasCoord.y].sort(
                    (a, b) => a - b,
                );
                this.scopeAnchor = null;
                const array = this.selectionManager.selectScope(sy, sx, ey, ex);
                // console.log("Arr", array);
                // console.log(sx, sy, ex, ey)
                const nodes = array
                    .map((x) => x.target)
                    .filter((x) => x instanceof EventStartNode);
                // console.log(nodes);
                switch (this.selectState) {
                    case SelectState.extend:
                        this.nodesSelection = this.nodesSelection.union(
                            new Set(nodes),
                        );
                        break;
                    case SelectState.replace:
                        this.nodesSelection = new Set(nodes);
                        break;
                    case SelectState.exclude:
                        this.nodesSelection = this.nodesSelection.difference(
                            new Set(nodes),
                        );
                        break;
                }
                this.nodesSelection = new Set(
                    [...this.nodesSelection].filter(
                        (note: EventStartNode<any>) => !!note.parentSeq,
                    ),
                );
                // console.log("bp")
                if (this.nodesSelection.size !== 0) {
                    this.dispatchEvent(
                        new KPANodeScopeselectedEvent(this.nodesSelection),
                    );
                }
                if (this.transientModeReturn !== null) {
                    this.state = this.transientModeReturn;
                    this.transientModeReturn = null;
                } else {
                    this.state = EventCurveEditorState.selectScope;
                }
                break;
            default:
                this.state = EventCurveEditorState.select;
        }
    }

    override calculatePos(
        beats: number,
        node: EventStartNode<string> | EventEndNode<string>,
        seqIndex: number,
        total: number,
    ): [number, number] {
        const x = ((seqIndex + 0.5) / total - 0.5) * this.innerWidth;
        return [
            x,
            -(TC.toBeats(node.time) - beats) * this.timeRatio +
                this.innerHeight * this.timeBasis,
        ];
    }

    override strokeCurve(
        context: CanvasRenderingContext2D,
        startNode: NonLastStartNode<string>,
        endNode: EventEndNode<string>,
        startXY: [number, number],
        endXY: [number, number],
        beats: number,
    ): void {
        drawLine(context, startXY[0], startXY[1], endXY[0], endXY[1]);
        context.fillStyle = "#DDD";
        context.fillText(startNode.value, startXY[0], startXY[1]);
    }

    override strokeLastLineSegment(
        context: CanvasRenderingContext2D,
        startNode: EventStartNode<string>,
        startXY: [number, number],
    ): void {
        drawLine(
            context,
            startXY[0],
            startXY[1],
            startXY[0],
            -this.clippingRect[3] / 2,
        );
        context.fillStyle = "#DDD";
        context.fillText(startNode.value, startXY[0], startXY[1]);
    }
}

export class ColorEventSequenceEditor extends EventSequenceEditor<RGB> {
    override readonly valueType = EventValueType.color;
    constructor(
        type: EventType.color,
        canvas: HTMLCanvasElement,
        clippingRect: LTWH,
        operationList: O.OperationList,
        parentEditorSet: EventSequenceEditors,
    ) {
        super(type, canvas, clippingRect, operationList, parentEditorSet);
        this.updateMatrix();
    }
    private syncPointedTime(coord: Coordinate): void {
        const timeDivisor = this.parentEditorSet.timeDivisor;

        const offsetBeats =
            (this.timeBasis * this.innerHeight - coord.y) /
            (this.timeGridInterval * this.timeRatio); // 文本事件编辑器没有第三层矩阵，因为没有值维度

        const accurateBeats = offsetBeats + this.lastBeats;
        let pointedBeats = Math.floor(accurateBeats);
        let beatFraction = Math.round(
            (accurateBeats - pointedBeats) * timeDivisor,
        );
        if (beatFraction === timeDivisor) {
            pointedBeats += 1;
            beatFraction = 0;
        }
        this.pointedTime = [
            pointedBeats,
            beatFraction,
            this.parentEditorSet.timeDivisor,
        ];
    }

    override moveHandler(event: PointerEvent): void {
        const coord = (this.canvasPoint = getCanvasCoordFromEvent(
            event,
            this.canvas,
            this.elementMatrixInverted,
            this.canvasMatrixInverted,
        ));

        this.syncPointedTime(coord);

        switch (this.state) {
            case EventCurveEditorState.selecting:
                // console.log("det")
                this.operationList.do(
                    new O.EventNodePairTimeChangeOperation(
                        this.selectedNode,
                        this.pointedTime,
                    ),
                );
        }
    }

    downHandler(event: PointerEvent) {
        const canvasCoord = (this.canvasPoint = getCanvasCoordFromEvent(
            event,
            this.canvas,
            this.elementMatrixInverted,
            this.canvasMatrixInverted,
        ));
        if (isReturn(this.selectionManager.click(canvasCoord))) {
            this.parentEditorSet.returnToGeneralActively();
            return;
        }
        if (!this.target) {
            this.createTarget();
            return;
        }
        // console.log("ECECoord:" , [x, y])
        switch (this.state) {
            case EventCurveEditorState.select:
            case EventCurveEditorState.selecting:
                const snode = this.selectionManager.click(canvasCoord);
                this.state = !snode
                    ? EventCurveEditorState.select
                    : EventCurveEditorState.selecting;
                if (snode && snode.target instanceof EventNode) {
                    this.selectedNode = snode.target;
                    this.dispatchEvent(
                        new KPANodeSelectedEvent(this.selectedNode),
                    );
                }
                // console.log(EventCurveEditorState[this.state])
                this.wasEditing = false;
                break;
            case EventCurveEditorState.edit:
                // 触屏单点没有 move，先按这次按下的位置重采时间
                this.syncPointedTime(canvasCoord);
                this.placeNode(null);
                this.state = EventCurveEditorState.selecting;
                this.wasEditing = true;
                break;
            case EventCurveEditorState.selectScope:
                this.startingCanvasPoint = canvasCoord;
                this.scopeAnchor = {
                    x: canvasCoord.x,
                    y:
                        (this.innerHeight * this.timeBasis - canvasCoord.y) /
                            this.timeRatio +
                        this.lastBeats,
                };
                this.state = EventCurveEditorState.selectingScope;
                break;
        }
    }

    upHandler(event: PointerEvent) {
        // 边缘滚动只在拖动期间有效
        this.parentEditorSet.stopEdgeScroll();

        // 这个方法和上面那个数值事件编辑器其实是一样的
        const canvasCoord = (this.canvasPoint = getCanvasCoordFromEvent(
            event,
            this.canvas,
            this.elementMatrixInverted,
            this.canvasMatrixInverted,
        ));
        switch (this.state) {
            case EventCurveEditorState.selecting:
                if (!this.wasEditing) {
                    this.state = EventCurveEditorState.select;
                } else if (this.transientModeReturn !== null) {
                    // 文本 / 颜色编辑器在按下时直接落子（没有预览 ghost），
                    // 单次放置完成后也要在这里回到原模式，不能停在放置态。
                    this.state = this.transientModeReturn;
                    this.transientModeReturn = null;
                } else {
                    this.state = EventCurveEditorState.edit;
                }
                break;
            case EventCurveEditorState.selectingScope:
                const start = this.scopeStartCanvas();
                const [sx, ex] = [start.x, canvasCoord.x].sort(
                    (a, b) => a - b,
                );
                const [sy, ey] = [start.y, canvasCoord.y].sort(
                    (a, b) => a - b,
                );
                this.scopeAnchor = null;
                const array = this.selectionManager.selectScope(sy, sx, ey, ex);
                // console.log("Arr", array);
                // console.log(sx, sy, ex, ey)
                const nodes = array
                    .map((x) => x.target)
                    .filter((x) => x instanceof EventStartNode);
                // console.log(nodes);
                switch (this.selectState) {
                    case SelectState.extend:
                        this.nodesSelection = this.nodesSelection.union(
                            new Set(nodes),
                        );
                        break;
                    case SelectState.replace:
                        this.nodesSelection = new Set(nodes);
                        break;
                    case SelectState.exclude:
                        this.nodesSelection = this.nodesSelection.difference(
                            new Set(nodes),
                        );
                        break;
                }
                this.nodesSelection = new Set(
                    [...this.nodesSelection].filter(
                        (note: EventStartNode<any>) => !!note.parentSeq,
                    ),
                );
                // console.log("bp")
                if (this.nodesSelection.size !== 0) {
                    this.dispatchEvent(
                        new KPANodeScopeselectedEvent(this.nodesSelection),
                    );
                }
                if (this.transientModeReturn !== null) {
                    this.state = this.transientModeReturn;
                    this.transientModeReturn = null;
                } else {
                    this.state = EventCurveEditorState.selectScope;
                }
                break;
            default:
                this.state = EventCurveEditorState.select;
        }
    }

    override calculatePos(
        beats: number,
        node: EventStartNode<RGB> | EventEndNode<RGB>,
        seqIndex: number,
        total: number,
    ): [number, number] {
        const x = ((seqIndex + 0.5) / total - 0.5) * this.innerWidth;
        return [
            x,
            -(TC.toBeats(node.time) - beats) * this.timeRatio +
                this.innerHeight * this.timeBasis,
        ];
    }

    override strokeCurve(
        context: CanvasRenderingContext2D,
        startNode: NonLastStartNode<RGB>,
        endNode: EventEndNode<RGB>,
        startXY: [number, number],
        endXY: [number, number],
        beats: number,
    ): void {
        if (this.nodesSelection.has(startNode)) {
            // 在外面已经设定了strokeStyle，因此这里不需要
            drawLine(context, startXY[0], startXY[1], endXY[0], endXY[1]);
            return;
        }
        const gradient = context.createLinearGradient(
            startXY[0],
            startXY[1],
            endXY[0],
            endXY[1],
        );
        const startValue = startNode.value;
        const endValue = endNode.value;

        gradient.addColorStop(0, rgb(...startValue));
        gradient.addColorStop(1, rgb(...endValue));
        const evaluator = startNode.evaluator;
        if (
            !(evaluator instanceof EasedEvaluator) ||
            evaluator.easing !== linearEasing
        ) {
            for (let i = 1; i < COLOR_INTERPOLATION_MAX_STOPS; i++) {
                const pos = COLOR_INTERPOLATION_STEP * i;
                const val: RGB =
                    evaluator instanceof ColorEasedEvaluator
                        ? evaluator.convert(startValue, endValue, pos)
                        : evaluator instanceof ExpressionEvaluator
                          ? evaluator.func(pos)
                          : evaluator instanceof MacroEvaluator
                            ? evaluator.consumers.get(startNode)?.func(pos)
                            : evaluator.eval(
                                  startNode,
                                  TC.toBeats(startNode.time) +
                                      pos *
                                          (TC.toBeats(endNode.time) -
                                              TC.toBeats(startNode.time)),
                              );
                // UNREACHABLE, theoretically
                gradient.addColorStop(pos, rgb(...val));
            }
        }
        context.strokeStyle = gradient;
        drawLine(context, startXY[0], startXY[1], endXY[0], endXY[1]);
    }

    override strokeLastLineSegment(
        context: CanvasRenderingContext2D,
        startNode: EventStartNode<RGB>,
        startXY: [number, number],
    ): void {
        context.strokeStyle = rgb(...startNode.value);
        drawLine(
            context,
            startXY[0],
            startXY[1],
            startXY[0],
            -this.clippingRect[3] / 2,
        );
    }
}
