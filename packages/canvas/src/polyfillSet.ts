/**

 * @author Zes Minkey Young
 * This file is an alternative for those users whose browsers don't support ESnext.Collection
 */

type SetLike<T> = { has(value: T): boolean; keys(): IterableIterator<T> };

function defineSetMethod(name: string, method: (...args: any[]) => unknown): void {
    if (typeof (Set.prototype as unknown as Record<string, unknown>)[name] === "function") {
        return;
    }

    Object.defineProperty(Set.prototype, name, {
        configurable: true,
        writable: true,
        value: method,
    });
}

defineSetMethod("union", function <T>(this: Set<T>, other: SetLike<T>): Set<T> {
    const result = new Set(this);

    for (const value of other.keys()) {
        result.add(value);
    }

    return result;
});

defineSetMethod("intersection", function <T>(this: Set<T>, other: SetLike<T>): Set<T> {
    return new Set([...this].filter((value) => other.has(value)));
});

defineSetMethod("difference", function <T>(this: Set<T>, other: SetLike<T>): Set<T> {
    return new Set([...this].filter((value) => !other.has(value)));
});

defineSetMethod(
    "symmetricDifference",
    function <T>(this: Set<T>, other: SetLike<T>): Set<T> {
        const result = new Set<T>();

        for (const value of this) {
            if (!other.has(value)) result.add(value);
        }

        for (const value of other.keys()) {
            if (!this.has(value)) result.add(value);
        }

        return result;
    },
);

defineSetMethod("isSubsetOf", function <T>(this: Set<T>, other: SetLike<T>): boolean {
    for (const value of this) {
        if (!other.has(value)) return false;
    }

    return true;
});

defineSetMethod("isSupersetOf", function <T>(this: Set<T>, other: SetLike<T>): boolean {
    for (const value of other.keys()) {
        if (!this.has(value)) return false;
    }

    return true;
});

defineSetMethod("isDisjointFrom", function <T>(this: Set<T>, other: SetLike<T>): boolean {
    for (const value of this) {
        if (other.has(value)) return false;
    }

    return true;
});

declare global {
    interface Set<T> {
        union(other: Set<T>): Set<T>;
        intersection(other: Set<T>): Set<T>;
        difference(other: Set<T>): Set<T>;
    }
}
