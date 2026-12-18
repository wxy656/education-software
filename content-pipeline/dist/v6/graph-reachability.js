export function reachable(adjacency, from, target) {
    const queue = [from];
    const seen = new Set(queue);
    for (let i = 0; i < queue.length; i++) {
        if (queue[i] === target)
            return true;
        for (const next of adjacency.get(queue[i]) ?? []) {
            if (!seen.has(next)) {
                seen.add(next);
                queue.push(next);
            }
        }
    }
    return false;
}
