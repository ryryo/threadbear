use serde_json::{json, Value};
use threadbear_core::reducer::{Event, EventPayload, Row, RowContent, TranscriptModel};

const RECEIPT: &str = "abcdef00-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SECOND: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TARGET: &str = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const TURN: &str = "chief-turn";

fn event(seq: i64, name: &str, turn: &str, extra: Value) -> Value {
    let mut event = json!({"seq": seq, "type": name, "turnId": turn, "threadId": "owner-thread", "ts": "2026-11-29T12:00:00Z"});
    event
        .as_object_mut()
        .expect("event envelope is a JSON object")
        .extend(
            extra
                .as_object()
                .expect("event fields are a JSON object")
                .clone(),
        );
    event
}

fn receipt(seq: i64, id: &str, kind: &str, turn: &str) -> Value {
    event(
        seq,
        "bot.creation.result",
        turn,
        json!({
            "receiptId": id, "kind": kind, "targetId": TARGET, "targetRevision": 3, "inputSeq": 1,
            "targetName": "ignored", "authority": {"open": true}
        }),
    )
}

fn decode(raw: Value) -> Event {
    Event::decode(&raw).expect("fixture has a valid event envelope")
}

fn results(model: &TranscriptModel) -> Vec<&Row> {
    model
        .rows()
        .iter()
        .filter(|r| r.kind().as_str() == "botCreationResult")
        .collect()
}

#[test]
fn live_finished_and_replayed_results_stay_outside_work() {
    let initial = vec![
        decode(event(
            1,
            "user.message",
            TURN,
            json!({"text": "Create a Bot and a Group"}),
        )),
        decode(event(2, "turn.started", TURN, json!({}))),
        decode(event(
            3,
            "reasoning",
            TURN,
            json!({"itemId": "r1", "text": "look at templates"}),
        )),
        decode(event(
            4,
            "tool.call",
            TURN,
            json!({"itemId": "call", "name": "create_bot", "kind": "mcp"}),
        )),
    ];
    let bot = decode(receipt(5, RECEIPT, "bot", TURN));
    let group = decode(receipt(6, SECOND, "group", TURN));
    let mut model = TranscriptModel::from_events(initial, None);
    model.apply(vec![bot.clone(), group]);
    assert_eq!(
        results(&model).iter().map(|r| r.seq).collect::<Vec<_>>(),
        [5, 6]
    );
    assert!(results(&model).iter().all(|r| !r.in_group));

    model.apply(vec![
        decode(event(
            7,
            "tool.result",
            TURN,
            json!({"itemId": "call", "text": "Created group \"Not a receipt\""}),
        )),
        decode(event(
            8,
            "assistant.text",
            TURN,
            json!({"itemId": "reply", "text": "Both are ready", "final": true}),
        )),
        decode(event(
            9,
            "turn.completed",
            TURN,
            json!({"outcome": "completed", "durationMs": 500}),
        )),
    ]);
    let expected = [
        "user",
        "group",
        "botCreationResult",
        "botCreationResult",
        "assistant",
        "footer",
    ];
    assert_eq!(
        model
            .rows()
            .iter()
            .map(|r| r.kind().as_str())
            .collect::<Vec<_>>(),
        expected
    );
    let RowContent::Group(work) = &model.rows()[1].content else {
        panic!("work group")
    };
    assert!(!work.is_expanded);
    assert_eq!(work.member_ids, ["r:r1", "t:call"]);

    let before = results(&model)[0].clone();
    assert!(model.apply(vec![bot]).is_empty());
    let other_turn = "later-turn";
    let mut conflicting_replay = receipt(10, &RECEIPT.to_ascii_uppercase(), "group", other_turn);
    conflicting_replay["targetRevision"] = json!(99);
    assert!(model.apply(vec![decode(conflicting_replay)]).is_empty());
    assert_eq!(model.last_seq(), 10);
    assert_eq!(results(&model), [&before, &model.rows()[3]]);
    assert_eq!(before.turn_id.as_deref(), Some(TURN));
    assert_eq!(before.id, format!("creation:{RECEIPT}"));
    {
        use threadbear_core::reducer::{BotCreationKind, BotCreationResult};
        assert_eq!(
            before.content,
            RowContent::BotCreationResult(BotCreationResult {
                receipt_id: RECEIPT.to_owned(),
                kind: BotCreationKind::Bot,
                target_id: TARGET.to_owned(),
                target_revision: 3,
                input_seq: 1,
            })
        );
        let RowContent::BotCreationResult(group) = &model.rows()[3].content else {
            panic!("Group creation result")
        };
        assert_eq!(group.kind, BotCreationKind::Group);
    }
    let rebuilt = TranscriptModel::from_events(model.events().to_vec(), None);
    assert_eq!(
        rebuilt
            .rows()
            .iter()
            .map(|r| r.kind().as_str())
            .collect::<Vec<_>>(),
        expected
    );
    assert_eq!(results(&rebuilt)[0].content, before.content);
}

#[test]
fn malformed_and_unknown_payloads_keep_the_sequence_but_draw_nothing() {
    let good = receipt(10, RECEIPT, "bot", TURN);
    for (key, bad_values) in [
        (
            "receiptId",
            vec![
                json!(77),
                json!("not a uuid"),
                json!("abcdef00-aaaa-4aaa-8aaa-aaaaaaaaaaaa-"),
            ],
        ),
        ("kind", vec![json!(false), json!("Bot"), json!("team")]),
        (
            "targetId",
            vec![json!({}), json!("cccccccc-cccc-4ccc-8ccc-cccccccccccg")],
        ),
        (
            "targetRevision",
            vec![json!(0), json!(-1), json!(1.5), json!("3")],
        ),
        (
            "inputSeq",
            vec![json!(0), json!(-1), json!(1.5), json!("1")],
        ),
        ("turnId", vec![json!(9), json!("  ")]),
    ] {
        let mut missing = good.clone();
        missing
            .as_object_mut()
            .expect("receipt fixture is a JSON object")
            .remove(key);
        for raw in std::iter::once(missing).chain(bad_values.into_iter().map(|bad| {
            let mut raw = good.clone();
            raw[key] = bad;
            raw
        })) {
            let event = decode(raw);
            assert_eq!(event.payload, EventPayload::Unknown, "{key}");
            let model = TranscriptModel::from_events(vec![event], None);
            assert_eq!(model.last_seq(), 10);
            assert!(
                model.rows().is_empty(),
                "invalid {key} must not even infer a working turn"
            );
        }
    }
    let mut unknown = good;
    unknown["seq"] = json!(1);
    unknown["type"] = json!("bot.creation.result.v2");
    assert!(TranscriptModel::from_events(vec![decode(unknown)], None)
        .rows()
        .is_empty());
}

#[test]
fn prepending_original_receipt_reuses_the_id_and_original_turn() {
    let mut model =
        TranscriptModel::from_events(vec![decode(receipt(8, RECEIPT, "bot", "newer"))], None);
    assert!(model.open_turn().is_none());
    let id = results(&model)[0].id.clone();
    model.prepend(vec![decode(receipt(5, RECEIPT, "bot", TURN))]);
    let row = model
        .row(&id)
        .expect("the prepended creation row retains its ID");
    assert_eq!(row.seq, 5);
    assert_eq!(row.turn_id.as_deref(), Some(TURN));
    assert_eq!(results(&model).len(), 1);
}
