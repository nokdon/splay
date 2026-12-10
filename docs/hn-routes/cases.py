"""Shortest paths on a unit-cost grid."""
import unittest

from grid import SAMPLE, manhattan
from search import shortest_path


class Routes(unittest.TestCase):
    def check_route(self, board, start, goal, steps):
        path = shortest_path(board, start, goal)
        if steps is None:
            self.assertEqual(path, [])
            return
        self.assertEqual((path[0], path[-1]), (start, goal))
        self.assertEqual(len(path) - 1, steps)
        for a, b in zip(path, path[1:]):
            self.assertEqual(manhattan(a, b), 1)
            r, c = b
            self.assertTrue(0 <= r < len(board) and 0 <= c < len(board[0]))
            self.assertNotEqual(board[r][c], "#")

    def test_detour(self):
        self.check_route(SAMPLE, (0, 0), (0, 4), 8)

    def test_tied_routes(self):
        self.check_route(("S..", ".#.", "..G"), (0, 0), (2, 2), 4)

    def test_no_route(self):
        self.check_route(("S#G", ".#."), (0, 0), (0, 2), None)

    def test_zero_steps(self):
        self.check_route((".",), (0, 0), (0, 0), 0)

    def test_corridor(self):
        self.check_route(("G..S",), (0, 3), (0, 0), 3)


if __name__ == "__main__":
    unittest.main()
