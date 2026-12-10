"""Check both worktrees against breadth-first search on seeded random maps."""
from collections import deque
import json
from pathlib import Path
from random import Random
import sys
import time


def load_solver(root):
    sys.path.insert(0, root)
    try:
        from search import shortest_path
    finally:
        sys.path.pop(0)
    # Each solver keeps its own queue policy after the next import.
    for name in ("search", "priority", "grid"):
        del sys.modules[name]
    return shortest_path


def distance(board, start, goal):
    pending = deque([(start, 0)])
    seen = {start}
    while pending:
        (row, column), steps = pending.popleft()
        if (row, column) == goal:
            return steps
        for r, c in ((row - 1, column), (row + 1, column), (row, column - 1), (row, column + 1)):
            if (0 <= r < len(board) and 0 <= c < len(board[0])
                    and board[r][c] != "#" and (r, c) not in seen):
                seen.add((r, c))
                pending.append(((r, c), steps + 1))
    return None


def check_route(path, board, start, goal, expected):
    if expected is None:
        assert not path
        return
    assert len(path) == expected + 1 and path[0] == start and path[-1] == goal
    assert all(0 <= r < len(board) and 0 <= c < len(board[0]) and board[r][c] != "#" for r, c in path)
    assert all(abs(r - u) + abs(c - v) == 1 for (r, c), (u, v) in zip(path, path[1:]))


def run(solvers):
    random = Random(23)
    width, height = 37, 19
    start, goal = (3, 2), (height - 4, width - 3)
    checked = 0
    last_draw = 0
    while True:
        density = random.uniform(0.10, 0.43)
        board = [["#" if random.random() < density else "." for _ in range(width)] for _ in range(height)]
        for row, column in (start, goal):
            board[row][column] = "."
        expected = distance(board, start, goal)
        for solve in solvers:
            check_route(solve(board, start, goal), board, start, goal, expected)
        checked += 1
        now = time.monotonic()
        if now - last_draw >= 0.25:
            last_draw = now
            print("\x1b[H\n  \x1b[1mShortest-path regression suite\x1b[0m\n\n"
                  "  Dijkstra and A* vs. a BFS oracle\n"
                  "  Same input for both worktrees\n\n"
                  f"  \x1b[1;36m{checked:,} maps checked\x1b[0m\n"
                  "  \x1b[32m0 mismatches\x1b[0m\n\n"
                  "  \x1b[36m●\x1b[0m Running on seeded maps\x1b[J", flush=True)


if __name__ == "__main__":
    roots = json.loads(Path(sys.argv[1]).read_text())
    solvers = [load_solver(root) for root in roots]
    print("\x1b[?1049h\x1b[?25l", end="", flush=True)
    try:
        run(solvers)
    finally:
        print("\x1b[?25h\x1b[?1049l", end="", flush=True)
