# SPDX-License-Identifier: GPL-3.0-or-later
"""Ask lc0 itself about many positions, for compare.html to hold this program against.

    python -I tools/make_references.py <lc0> <official .pb.gz> <how many> <references.json> [backend]

lc0 chooses its backend itself, unless one is named, such as cuda (which needs an NVIDIA card), blas or
eigen (which need no card).

By LorenChess (leela-uci 1.1.0). Changed in December 2026: centipawns, more positions from the
middle of a game, and the comparison is made in the browser. Needs python-chess.
"""

import json
import random
import re
import subprocess
import sys

import chess

#: Positions that random games rarely reach.
SPECIAL = [
    (None, "g1f3 g8f6 f3g1 f6g8 g1f3 g8f6 f3g1 f6g8"),
    (None, "g1f3 g8f6 f3g1 f6g8 g1f3 g8f6 f3g1 f6g8 e2e4 c7c5 g1f3 d7d6 d2d4"),
    (None, "e2e4 e7e5 g1f3 b8c6 f1c4 g8f6 e1g1 f8c5 d2d3 d7d6 c1g5 h7h6"),
    ("r3k2r/pppq1ppp/2npbn2/2b1p3/2B1P3/2NPBN2/PPPQ1PPP/R3K2R w KQkq - 4 8", ""),
    ("r3k2r/pppq1ppp/2npbn2/2b1p3/2B1P3/2NPBN2/PPPQ1PPP/R3K2R b KQkq - 4 8", ""),
    ("r3k2r/pppq1ppp/2npbn2/2b1p3/2B1P3/2NPBN2/PPPQ1PPP/R3K2R w KQkq - 4 8", "a1b1 a8b8"),
    ("1n1n3k/PPP5/8/8/8/8/5ppp/K1N1N3 w - - 0 1", ""),
    ("1n1n3k/PPP5/8/8/8/8/5ppp/K1N1N3 b - - 0 1", ""),
    ("8/P6k/8/8/8/8/7K/8 w - - 0 1", "h2g3 h7g6"),
    ("rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3", ""),
    ("rnbqkbnr/ppp1p1pp/8/3pPp2/8/8/PPPP1PPP/RNBQKBNR w KQkq f6 0 3", "d2d4 b8c6"),
    ("rnbqkbnr/ppp1pppp/8/8/3pP3/5N2/PPPP1PPP/RNBQKB1R b KQkq e3 0 3", ""),
    ("8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1", "e2e4"),
    ("8/5k2/8/8/8/3Q4/8/K7 w - - 97 120", ""),
]


def positions(count: int):
    """List pairs of a first position and the moves after it."""
    rng = random.Random(20261229)
    for fen, moves in SPECIAL:
        yield chess.Board(fen) if fen else chess.Board(), moves.split()
    left = count - len(SPECIAL)
    while left > 0:
        board = chess.Board()
        for _ in range(rng.randint(0, 40)):
            if not board.is_game_over():
                board.push(rng.choice(list(board.legal_moves)))
        first = chess.Board(board.fen(en_passant="fen")) if left % 2 else chess.Board()
        moves = [] if left % 2 else [move.uci() for move in board.move_stack]
        for _ in range(rng.randint(0, 12)):
            if board.is_game_over():
                break
            move = rng.choice(list(board.legal_moves))
            board.push(move)
            moves.append(move.uci())
        if not board.is_game_over():
            left -= 1
            yield first, moves


OPTIONS = {
    "VerboseMoveStats": "true",
    "UCI_ShowWDL": "true",
    "PolicyTemperature": "1.0",
    "SmartPruningFactor": "0",
}


class Lc0:
    """The program of the Leela Chess Zero project, with one look at each position."""

    def __init__(self, program: str, network: str, backend: str = "") -> None:
        self.running = subprocess.Popen(
            [program],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            bufsize=1,
        )
        chosen = {"Backend": backend} if backend else {}
        for name, value in {"WeightsFile": network, **OPTIONS, **chosen}.items():
            self.say(f"setoption name {name} value {value}")
        self.ask("isready", "readyok")

    def say(self, line: str) -> None:
        self.running.stdin.write(line + "\n")

    def ask(self, line: str, until: str) -> list[str]:
        self.say(line)
        heard = []
        for said in self.running.stdout:
            heard.append(said)
            if said.startswith(until):
                return heard
        raise RuntimeError("lc0 has ended")

    def look(self, position: str) -> dict:
        self.say("ucinewgame")
        self.say(f"position {position}")
        shares, score, wdl = {}, None, None
        for line in self.ask("go nodes 1", "bestmove"):
            if found := re.match(r"info string (\S+)\s+\(\s*\d+\s*\).*\(P:\s*([\d.]+)%\)", line):
                shares[found[1]] = float(found[2]) / 100
            if found := re.search(r"score cp (-?\d+)", line):
                score = int(found[1])
            if found := re.search(r"wdl (\d+) (\d+) (\d+)", line):
                wdl = [int(each) for each in found.groups()]
        return {"shares": shares, "cp": score, "wdl": wdl}


def main(program: str, network: str, count: str, out: str, backend: str = "") -> None:
    lc0 = Lc0(program, network, backend)
    all_of_them = []
    for board, moves in positions(int(count)):
        first = (
            "startpos"
            if board.fen() == chess.STARTING_FEN
            else f"fen {board.fen(en_passant='fen')}"
        )
        position = f"{first} moves {' '.join(moves)}" if moves else first
        said = lc0.look(position)
        for uci in moves:
            board.push_uci(uci)
        shares = said["shares"]
        for move in board.legal_moves:
            # lc0 names castling as the king who takes his own rook.
            if board.is_castling(move):
                rank = move.uci()[1]
                own = f"e{rank}{'h' if board.is_kingside_castling(move) else 'a'}{rank}"
                if own in shares:
                    shares[move.uci()] = shares.pop(own)
        shares.pop("node", None)
        assert set(shares) == {move.uci() for move in board.legal_moves}, position
        all_of_them.append({"position": position, **said})
    lc0.say("quit")
    with open(out, "w", encoding="utf-8") as file:
        json.dump(all_of_them, file)
    print(f"{len(all_of_them)} positions")


if __name__ == "__main__":
    main(*sys.argv[1:])
