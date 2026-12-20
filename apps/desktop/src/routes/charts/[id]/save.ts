import { saveChart as _saveChart } from "#/background";
import type { Chart } from "kipphi";
import { chartId } from "./store";

export async function saveChart(chart: Chart, message: string, beutify = false) {
    const id = chartId;
    if (!id) {
        throw new Error("Chart ID is not set");
    }
    await _saveChart(id, chart, message, beutify);
    chart.modified = false;
    callbackfns.forEach(fn => fn());
}

let callbackfns: (() => void)[] = [];

export function onSave(callbackfn: () => void): () => void {
    callbackfns.push(callbackfn);

    return () => {
        const index = callbackfns.indexOf(callbackfn);

        if (index >= 0) callbackfns.splice(index, 1);
    };
}

