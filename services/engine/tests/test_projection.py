"""The projected view."""

from seti_engine.models import Options
from seti_engine.projection import project
from seti_engine.setup import new_game


def test_the_view_says_where_each_planet_lies_now() -> None:
    """The highlight of a visit goes to the space of the solar system where the planet lies at this moment (the discs turn)."""
    from seti_engine import solar

    s = new_game(Options(players=2, seed=3))
    cells = project(s, 0).planet_cells
    assert cells["mars"] == list(solar.find_cell(s, "PLANET:MARS") or ())
    assert set(cells) <= set(s.planets)


def test_a_gain_that_does_not_fit_is_in_the_log() -> None:
    """RES-01, RES-02: publicity stops at 10 and the data pool at 6; the events say how much was lost and what caused it."""
    from seti_engine import effects, trail

    s = new_game(Options(players=2, seed=3))
    p = s.players[0]
    p.publicity, p.data_pool = 9, 5
    with trail.scope(s, {"kind": "card", "card": "1"}):
        effects.gain_publicity(s, p, 3)
        effects.gain_data(s, p, 4)
    assert (p.publicity, p.data_pool) == (10, 6)
    caps = [e for e in trail.events_of(s) if e["type"] == "capped"]
    assert [(e["kind"], e["n"]) for e in caps] == [("publicity", 2), ("data", 3)]
    assert all(e["player"] == 0 and e["source"] == {"kind": "card", "card": "1"} for e in caps)


def test_the_view_has_the_solar_system_after_each_of_the_next_rotations_and_the_game_is_not_changed() -> None:
    """ROTATE-02: the previews turn the discs on a copy, in any phase; the probes of the discs that turn ride along."""
    from seti_engine import solar

    s = new_game(Options(players=2, seed=3))  # the setup phase: the preview is there too
    before = s.model_dump()
    v = project(s, 0)
    assert s.model_dump() == before  # the game itself is not turned
    pv = v.rotation_previews
    assert len(pv) == 24 and [p.disc for p in pv[:4]] == [1, 2, 3, 1]
    assert pv[0].disc_angles == [(a + (1 if i < 1 else 0)) % 8 for i, a in enumerate(s.disc_angles)]
    assert pv[-1].disc_angles == s.disc_angles  # after 24 rotations every disc is back
    copy = s.model_copy(deep=True)
    solar.rotate(copy)
    assert pv[0].planet_cells == {k: list(solar.find_cell(copy, f"PLANET:{k.upper()}") or ()) for k in pv[0].planet_cells}
    assert [p["id"] for p in pv[0].probes] == [p.id for p in s.probes]


def test_the_exertian_cards_played_face_down_are_turned_over_for_everybody_when_the_game_is_over() -> None:  # ALIEN-EXE-06
    state = new_game(Options(players=2, seed=3))
    state.players[0].exertian_played = ["ET.41", "ET.42"]
    state.players[0].exertian_hand = ["ET.43"]
    # during the game only the owner sees them
    assert project(state, 0).state.players[0].exertian_played == ["ET.41", "ET.42"]
    assert project(state, 1).state.players[0].exertian_played == ["?", "?"]
    assert project(state, None).state.players[0].exertian_played == ["?", "?"]
    # when the game is over every viewer, a spectator too, sees them; the cards that were only held stay hidden
    state.phase = "finished"
    for viewer in (0, 1, None):
        v = project(state, viewer)
        assert v.state.players[0].exertian_played == ["ET.41", "ET.42"]
        assert v.counts.exertian_played[0] == 2
        assert v.trackers[0].danger_cards is not None, "the danger of the cards is known to all once they are turned over"
    assert project(state, 1).state.players[0].exertian_hand == ["?"]


def test_an_undiscovered_species_board_does_not_show_which_species_it_is() -> None:
    """CLAUDE.md rule 6: the boards of the species have different numbers of spaces, so a face-down board is shown with the same blank
    shape."""
    from seti_engine import species

    shapes = []
    for first in ("anomalies", "mascamites", "exertians"):
        s = new_game(Options(players=2, seed=3))
        s.species[0].species = first
        s.species[0].board = species.new_board(first)
        shapes.append(project(s, 0).state.species[0].board)
    assert shapes[0] == shapes[1] == shapes[2]


def test_no_view_holds_the_seed_and_the_game_keeps_it() -> None:
    """CLAUDE.md rule 6: whoever knows the seed can deal the same game again and read every deck and every hand."""
    seed = 7391046625518273
    s = new_game(Options(players=2, seed=seed))
    for phase in ("play", "finished"):
        s.phase = phase  # type: ignore[assignment]
        for viewer in (0, 1, None):
            assert str(seed) not in project(s, viewer).model_dump_json()
    assert s.options.seed == seed
