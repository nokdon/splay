"""Profile a route between shelves on a fixed unit-cost grid."""
import json

from search import shortest_path


def profile():
    board = [["."] * 52 for _ in range(20)]
    for column, (aisle_top, aisle_bottom) in zip((7, 18, 29, 40), ((9, 11), (7, 11), (10, 12), (8, 10))):
        for row in (*range(2, aisle_top), *range(aisle_bottom, 18)):
            board[row][column:column + 5] = ["#"] * 5
    visited = set()
    path = shortest_path(board, (13, 2), (9, 49), visited=visited)
    return dict(board=["".join(row) for row in board], path=path, visited=sorted(visited))


if __name__ == "__main__":
    print(json.dumps(profile()))
