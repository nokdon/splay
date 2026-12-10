"""A shared search loop with a per-worktree queue policy."""
from heapq import heappop, heappush

from grid import neighbors, route
from priority import priority


def shortest_path(board, start, goal, *, visited=None):
    queue = [(priority(0, start, goal), 0, start)]
    cost = {start: 0}
    parent = {start: None}
    while queue:
        _, steps, cell = heappop(queue)
        if steps != cost[cell]:
            continue
        if visited is not None:
            visited.add(cell)
        if cell == goal:
            return route(parent, cell)
        for nxt in neighbors(board, cell):
            candidate = steps + 1
            if candidate < cost.get(nxt, float("inf")):
                cost[nxt] = candidate
                parent[nxt] = cell
                heappush(queue, (priority(candidate, nxt, goal), candidate, nxt))
    return []
