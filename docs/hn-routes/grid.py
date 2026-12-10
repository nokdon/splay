"""Rectangular, unit-cost grid. A cell is a (row, column) tuple."""

SAMPLE = (
    "S.#.G",
    "#.#.#",
    "#...#",
)


def manhattan(a, b):
    return abs(a[0] - b[0]) + abs(a[1] - b[1])


def neighbors(board, cell):
    r, c = cell
    for dr, dc in ((-1, 0), (0, 1), (1, 0), (0, -1)):
        nr, nc = r + dr, c + dc
        if 0 <= nr < len(board) and 0 <= nc < len(board[0]) and board[nr][nc] != "#":
            yield nr, nc


def route(parent, cell):
    path = []
    while cell is not None:
        path.append(cell)
        cell = parent[cell]
    return path[::-1]
