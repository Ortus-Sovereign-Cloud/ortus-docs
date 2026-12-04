//! Docs on both installation shapes, with a stand-in drive: two people
//! edit one document (their updates are kept in order and handed to
//! every editor; a checkpoint folds them in and its text goes to search), comments, named versions, and the
//! review route (in order, approve, send back with a comment). Nobody
//! reaches a document the drive does not let them see.

mod common;

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use base64::Engine;
use ortus_core::app::{App, AppInfo, Group};
use ortus_core::auth::accounts::Role;
use ortus_core::instance::{testing_auth::signed_in, Instance};
use ortus_core::interfaces::{Drive, DriveItem, ItemRef};
use ortus_core::storage::BoxFuture;
use rust_web_server::test_client::TestClient;
use serde_json::{json, Value};

/// An item: owner, name, roles by user.
type Entry = (String, String, HashMap<String, String>);

#[derive(Default)]
struct Items(Mutex<HashMap<String, Entry>>);

impl Drive for Items {
    fn save<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
        _: &'a str,
        _: &'a [u8],
        _: &'a str,
        _: Option<&'a str>,
    ) -> BoxFuture<'a, Result<ItemRef, String>> {
        Box::pin(async { Err("no".into()) })
    }
    fn create<'a>(
        &'a self,
        user: &'a str,
        _: &'a str,
        name: &'a str,
        _: &'a str,
    ) -> BoxFuture<'a, Result<ItemRef, String>> {
        let id = format!("d{}", self.0.lock().unwrap().len() + 1);
        self.0.lock().unwrap().insert(
            id.clone(),
            (
                user.to_string(),
                name.to_string(),
                HashMap::from([(user.to_string(), "owner".to_string())]),
            ),
        );
        Box::pin(async move {
            Ok(ItemRef {
                app: "drive".into(),
                id: id.clone(),
                path: format!("/docs?doc={id}"),
            })
        })
    }
    fn describe<'a>(
        &'a self,
        user: &'a str,
        id: &'a str,
    ) -> BoxFuture<'a, Result<Option<DriveItem>, String>> {
        let found = self
            .0
            .lock()
            .unwrap()
            .get(id)
            .and_then(|(owner, name, roles)| {
                roles.get(user).map(|role| DriveItem {
                    id: id.into(),
                    name: name.clone(),
                    mime: "application/vnd.ortus.doc".into(),
                    owner: owner.clone(),
                    role: role.clone(),
                    label: Some("official-sensitive".into()),
                    path: vec!["Plans".into()],
                    modified_at: 1,
                })
            });
        Box::pin(async move { Ok(found) })
    }
    fn rename<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
        _: &'a str,
    ) -> BoxFuture<'a, Result<(), String>> {
        Box::pin(async { Ok(()) })
    }
}

struct FakeDrive(Arc<Items>);

impl App for FakeDrive {
    fn info(&self) -> AppInfo {
        AppInfo {
            id: "drive",
            group: Group::Create,
            path: "/drive",
            order: 1,
        }
    }
    fn provide(&self, _: &Arc<Instance>, services: &ortus_core::services::Services) {
        let drive: Arc<dyn Drive> = self.0.clone();
        services.provide("drive", drive);
    }
    // The owners of items shared with the user, as the real drive answers.
    fn search_owners<'a>(&'a self, _: &'a Instance, user: &'a str) -> BoxFuture<'a, Vec<String>> {
        let owners = self
            .0
             .0
            .lock()
            .unwrap()
            .values()
            .filter(|(owner, _, roles)| owner != user && roles.contains_key(user))
            .map(|(owner, _, _)| owner.clone())
            .collect();
        Box::pin(async move { owners })
    }
}

const B64: base64::engine::GeneralPurpose = base64::engine::general_purpose::STANDARD;

fn call<A: rust_web_server::application::Application>(
    client: &TestClient<A>,
    token: &str,
    method: &str,
    path: &str,
    body: Option<Vec<u8>>,
    json_body: bool,
) -> (i16, Value) {
    let url = format!("/api/v1{path}");
    let mut r = match method {
        "GET" => client.get(&url),
        "PATCH" => client.patch(&url),
        _ => client.post(&url),
    };
    r = r
        .header("Authorization", &format!("Bearer {token}"))
        .header("X-Requested-With", "ortus");
    if let Some(b) = body {
        r = r
            .header(
                "Content-Type",
                if json_body {
                    "application/json"
                } else {
                    "application/octet-stream"
                },
            )
            .body_bytes(b);
    }
    let response = r.send();
    (
        response.status(),
        serde_json::from_slice(response.body_bytes()).unwrap_or(Value::Null),
    )
}

#[test]
fn two_people_edit_one_document_and_send_it_for_approval() {
    for (name, base, _keep) in common::installations() {
        let items = Arc::new(Items::default());
        let mut apps = ortus_docs::apps();
        apps.push(Arc::new(FakeDrive(Arc::clone(&items))));
        let instance = ortus_core::instance::testing_store::instance(Arc::clone(&base.store), apps);
        for app in instance.apps.clone() {
            app.provide(&instance, &instance.services);
        }
        let client = TestClient::new(ortus_core::app(Arc::clone(&instance)));
        let marek = signed_in(&instance, "marek@ministry.example", Role::Member);
        let ana = signed_in(&instance, "ana@ministry.example", Role::Member);
        let olena = signed_in(&instance, "olena@ministry.example", Role::Member);
        let sam = signed_in(&instance, "sam@ministry.example", Role::Member);
        let id_of = |e: &str| {
            ortus_core::runtime::block_on(ortus_core::auth::accounts::by_email(
                instance.store.as_ref(),
                e,
            ))
            .unwrap()
            .unwrap()
            .id
        };

        let (status, made) = call(
            &client,
            &marek,
            "POST",
            "/docs/documents",
            Some(
                json!({"name": "Flood response plan 2026"})
                    .to_string()
                    .into_bytes(),
            ),
            true,
        );
        assert_eq!(200, status, "{name}: {made}");
        let doc = made["id"].as_str().unwrap().to_string();
        // Ana may edit, Olena may view (she reviews), Sam nothing.
        items.0.lock().unwrap().get_mut(&doc).unwrap().2.extend([
            (id_of("ana@ministry.example"), "edit".to_string()),
            (id_of("olena@ministry.example"), "view".to_string()),
        ]);

        // Two editors write (updates are opaque to the server).
        assert_eq!(
            200,
            call(
                &client,
                &marek,
                "POST",
                &format!("/docs/documents/{doc}/updates?client=m1"),
                Some(b"update-one".to_vec()),
                false
            )
            .0
        );
        assert_eq!(
            200,
            call(
                &client,
                &ana,
                "POST",
                &format!("/docs/documents/{doc}/updates?client=a1"),
                Some(b"update-two".to_vec()),
                false
            )
            .0
        );
        assert_eq!(
            400,
            call(
                &client,
                &ana,
                "POST",
                &format!("/docs/documents/{doc}/updates?client=a1"),
                Some(Vec::new()),
                false
            )
            .0,
            "{name}"
        );
        assert_eq!(
            404,
            call(
                &client,
                &sam,
                "GET",
                &format!("/docs/documents/{doc}"),
                None,
                false
            )
            .0,
            "{name}: not his"
        );
        assert_eq!(
            403,
            call(
                &client,
                &olena,
                "POST",
                &format!("/docs/documents/{doc}/updates?client=o1"),
                Some(b"x".to_vec()),
                false
            )
            .0,
            "{name}: view only"
        );

        // Opening it gives every update, in order.
        let (_, opened) = call(
            &client,
            &olena,
            "GET",
            &format!("/docs/documents/{doc}"),
            None,
            false,
        );
        assert_eq!(
            (
                json!("official-sensitive"),
                json!("view"),
                json!(2),
                Value::Null
            ),
            (
                opened["label"].clone(),
                opened["role"].clone(),
                opened["seq"].clone(),
                opened["base"].clone()
            ),
            "{name}"
        );
        let updates: Vec<Vec<u8>> = opened["updates"]
            .as_array()
            .unwrap()
            .iter()
            .map(|u| B64.decode(u.as_str().unwrap()).unwrap())
            .collect();
        assert_eq!(
            vec![b"update-one".to_vec(), b"update-two".to_vec()],
            updates,
            "{name}"
        );

        // A checkpoint folds them in; its text goes to search.
        let structure = json!({"type": "doc", "content": [{"type": "heading", "content": [{"type": "text", "text": "Flood response plan 2026"}]}, {"type": "paragraph", "content": [{"type": "text", "text": "Each district opens at least one shelter."}]}]});
        let (status, cp) = call(
            &client,
            &ana,
            "POST",
            &format!("/docs/documents/{doc}/checkpoint"),
            Some(
                json!({"seq": 2, "state": B64.encode(b"merged"), "doc": structure})
                    .to_string()
                    .into_bytes(),
            ),
            true,
        );
        assert_eq!(
            (200, json!(true)),
            (status, cp["taken"].clone()),
            "{name}: {cp}"
        );
        let (_, stale) = call(
            &client,
            &ana,
            "POST",
            &format!("/docs/documents/{doc}/checkpoint"),
            Some(
                json!({"seq": 1, "state": B64.encode(b"older"), "doc": {}})
                    .to_string()
                    .into_bytes(),
            ),
            true,
        );
        assert_eq!(
            json!(false),
            stale["taken"],
            "{name}: an older checkpoint is ignored"
        );
        let (_, again) = call(
            &client,
            &marek,
            "GET",
            &format!("/docs/documents/{doc}"),
            None,
            false,
        );
        assert_eq!(
            (json!(B64.encode(b"merged")), 0, json!(2)),
            (
                again["base"].clone(),
                again["updates"].as_array().unwrap().len(),
                again["seq"].clone()
            ),
            "{name}"
        );
        let hits = ortus_core::runtime::block_on(ortus_core::search::search(
            &instance,
            &id_of("marek@ministry.example"),
            &ortus_core::search::Query::parse("shelter"),
            10,
        ))
        .unwrap();
        assert_eq!(
            vec!["Flood response plan 2026".to_string()],
            hits.iter().map(|h| h.title.clone()).collect::<Vec<_>>(),
            "{name}"
        );
        // Olena, who may view it, finds it too; someone it is not shared
        // with does not.
        let titles = |who: &str| {
            ortus_core::runtime::block_on(ortus_core::search::search(
                &instance,
                &id_of(who),
                &ortus_core::search::Query::parse("shelter"),
                10,
            ))
            .unwrap()
            .into_iter()
            .map(|h| h.title)
            .collect::<Vec<_>>()
        };
        assert_eq!(
            vec!["Flood response plan 2026".to_string()],
            titles("olena@ministry.example"),
            "{name}"
        );
        signed_in(&instance, "jonas@ministry.example", Role::Member);
        assert!(titles("jonas@ministry.example").is_empty(), "{name}");

        // Comments, assigned.
        let (status, c) = call(&client, &marek, "POST", &format!("/docs/documents/{doc}/comments"), Some(json!({"body": "Hydrology says 3.8 m is safer. @Anna can you confirm?", "quote": "4.0 m", "assign": "ana@ministry.example"}).to_string().into_bytes()), true);
        assert_eq!(200, status, "{name}: {c}");
        let thread = c["thread"].as_str().unwrap().to_string();
        call(
            &client,
            &ana,
            "POST",
            &format!("/docs/documents/{doc}/comments"),
            Some(
                json!({"thread": thread, "body": "Confirmed."})
                    .to_string()
                    .into_bytes(),
            ),
            true,
        );
        let (_, list) = call(
            &client,
            &olena,
            "GET",
            &format!("/docs/documents/{doc}/comments"),
            None,
            false,
        );
        assert_eq!(2, list["comments"].as_array().unwrap().len());
        assert_eq!(
            json!("ana@ministry.example"),
            list["comments"][0]["assignedTo"],
            "{name}"
        );
        // Marek hears Ana replied in his thread.
        let (_, notes) = call(&client, &marek, "GET", "/notifications", None, false);
        let reply = notes["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|n| n["key"] == "reply")
            .cloned()
            .unwrap_or_default();
        assert_eq!(
            json!("ana@ministry.example"),
            reply["args"]["who"],
            "{name}: {notes}"
        );
        assert!(
            reply["path"]
                .as_str()
                .unwrap_or_default()
                .ends_with(&format!("&comment={thread}")),
            "{name}: {notes}"
        );

        // The review route: Olena, then Ana. Olena approves; Ana sends back.
        let (status, review) = call(&client, &marek, "POST", &format!("/docs/documents/{doc}/reviews"), Some(json!({"steps": [{"email": "olena@ministry.example", "title": "Logistics review"}, {"email": "ana@ministry.example", "title": "Director signs"}], "facts": {"kind": "purchase", "amount": 1_840_000, "currency": "eur", "cost_code": "FR-26", "supplier": "Kreska Print"}}).to_string().into_bytes()), true);
        assert_eq!(200, status, "{name}: {review}");
        let rid = review["id"].as_str().unwrap().to_string();
        // A request's facts ride with the route, as sent.
        assert_eq!(
            json!({"kind": "purchase", "amount": 1_840_000, "currency": "EUR", "cost_code": "FR-26", "supplier": "Kreska Print", "from": null, "to": null, "attachment": null, "attachment_name": null}),
            review["facts"],
            "{name}: {review}"
        );
        let (_, sent) = call(&client, &marek, "GET", "/docs/reviews/sent", None, false);
        assert_eq!(json!(rid), sent["reviews"][0]["id"], "{name}: {sent}");
        assert_eq!(json!("FR-26"), sent["reviews"][0]["facts"]["cost_code"]);
        // Olena asks Marek a question: a thread for him, and he is told.
        let (status, asked) = call(
            &client,
            &olena,
            "POST",
            &format!("/docs/reviews/{rid}/questions"),
            Some(
                json!({"text": "Is this the second batch?"})
                    .to_string()
                    .into_bytes(),
            ),
            true,
        );
        assert_eq!(200, status, "{name}: {asked}");
        let (_, his) = call(&client, &marek, "GET", "/notifications", None, false);
        assert!(
            his["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|i| i["key"] == "question"),
            "{name}: {his}"
        );
        // Only someone in the route asks.
        let (status, _) = call(
            &client,
            &marek,
            "POST",
            &format!("/docs/reviews/{rid}/questions"),
            Some(json!({"text": "x"}).to_string().into_bytes()),
            true,
        );
        assert_eq!(404, status, "{name}");
        let (_, waiting) = call(&client, &olena, "GET", "/docs/reviews/mine", None, false);
        // Today (core's start page): her turn to approve; Ana's open
        // comment; the document Marek edited.
        let (_, today) = call(&client, &olena, "GET", "/today", None, false);
        assert_eq!(
            json!("approval"),
            today["needs"][0]["kind"],
            "{name}: {today}"
        );
        assert_eq!(
            json!("Flood response plan 2026"),
            today["needs"][0]["title"],
            "{name}: {today}"
        );
        assert_eq!(
            json!(format!("/docs?review={rid}")),
            today["needs"][0]["path"],
            "{name}: {today}"
        );
        let (_, anas) = call(&client, &ana, "GET", "/today", None, false);
        let comments: Vec<&Value> = anas["needs"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|i| i["kind"] == "comments")
            .collect();
        assert_eq!(1, comments.len(), "{name}: {anas}");
        assert_eq!(json!(1), comments[0]["count"], "{name}: {anas}");
        assert_eq!(
            json!("Flood response plan 2026"),
            waiting["waiting"][0]["name"],
            "{name}"
        );
        // Her turn: an approval in her notifications (not yet Ana's).
        let (_, hers) = call(&client, &olena, "GET", "/notifications", None, false);
        let approval = hers["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["kind"] == "approval")
            .cloned()
            .expect("an approval");
        assert_eq!(
            ("review", "Flood response plan 2026"),
            (
                approval["key"].as_str().unwrap(),
                approval["args"]["what"].as_str().unwrap()
            ),
            "{name}"
        );
        let (_, anas) = call(&client, &ana, "GET", "/notifications", None, false);
        assert!(
            !anas["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|i| i["kind"] == "approval"),
            "{name}: not yet"
        );
        assert_eq!(
            403,
            call(
                &client,
                &ana,
                "POST",
                &format!("/docs/reviews/{rid}/decide"),
                Some(json!({"approve": true}).to_string().into_bytes()),
                true
            )
            .0,
            "{name}: not her turn"
        );
        let (_, after) = call(
            &client,
            &olena,
            "POST",
            &format!("/docs/reviews/{rid}/decide"),
            Some(json!({"approve": true}).to_string().into_bytes()),
            true,
        );
        assert_eq!(
            (json!("approved"), json!("current")),
            (
                after["steps"][0]["state"].clone(),
                after["steps"][1]["state"].clone()
            ),
            "{name}"
        );
        // Olena's decided list has it now.
        let (_, decided) = call(&client, &olena, "GET", "/docs/reviews/decided", None, false);
        assert_eq!(json!(rid), decided["reviews"][0]["id"], "{name}: {decided}");
        let (_, anas) = call(&client, &ana, "GET", "/notifications", None, false);
        assert!(
            anas["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|i| i["kind"] == "approval"),
            "{name}: now Ana's turn"
        );
        assert_eq!(
            400,
            call(
                &client,
                &ana,
                "POST",
                &format!("/docs/reviews/{rid}/decide"),
                Some(json!({"approve": false}).to_string().into_bytes()),
                true
            )
            .0,
            "{name}: a reason to send back"
        );
        let (_, back) = call(
            &client,
            &ana,
            "POST",
            &format!("/docs/reviews/{rid}/decide"),
            Some(
                json!({"approve": false, "comment": "Use 3.8 m."})
                    .to_string()
                    .into_bytes(),
            ),
            true,
        );
        assert_eq!(json!("returned"), back["state"], "{name}");
        // Sam cannot be a reviewer: he cannot open it.
        assert_eq!(
            400,
            call(
                &client,
                &marek,
                "POST",
                &format!("/docs/documents/{doc}/reviews"),
                Some(
                    json!({"steps": [{"email": "sam@ministry.example"}]})
                        .to_string()
                        .into_bytes()
                ),
                true
            )
            .0,
            "{name}"
        );
    }
}

/// The slice review's findings: commenters cannot checkpoint; a step is
/// decided once; a route skips people who left and can be withdrawn;
/// reviewers see the version that was sent; documents the drive no
/// longer has are swept away; a reader too far behind is told to reload.
#[test]
fn routes_hold_under_races_departures_and_edits() {
    for (name, base, _keep) in common::installations() {
        let items = Arc::new(Items::default());
        let mut apps = ortus_docs::apps();
        apps.push(Arc::new(FakeDrive(Arc::clone(&items))));
        let instance = ortus_core::instance::testing_store::instance(Arc::clone(&base.store), apps);
        for app in instance.apps.clone() {
            app.provide(&instance, &instance.services);
        }
        let client = TestClient::new(ortus_core::app(Arc::clone(&instance)));
        let marek = signed_in(&instance, "marek@ministry.example", Role::Member);
        let ana = signed_in(&instance, "ana@ministry.example", Role::Member);
        let olena = signed_in(&instance, "olena@ministry.example", Role::Member);
        signed_in(&instance, "sam@ministry.example", Role::Member);
        let id_of = |e: &str| {
            ortus_core::runtime::block_on(ortus_core::auth::accounts::by_email(
                instance.store.as_ref(),
                e,
            ))
            .unwrap()
            .unwrap()
            .id
        };
        let post = |token: &str, path: &str, v: Value| {
            call(
                &client,
                token,
                "POST",
                path,
                Some(v.to_string().into_bytes()),
                true,
            )
        };
        let (_, made) = post(&marek, "/docs/documents", json!({"name": "Shelter rota"}));
        let doc = made["id"].as_str().unwrap().to_string();
        items.0.lock().unwrap().get_mut(&doc).unwrap().2.extend([
            (id_of("ana@ministry.example"), "comment".to_string()),
            (id_of("olena@ministry.example"), "view".to_string()),
        ]);
        let first = json!({"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Rota as sent."}]}]});
        call(
            &client,
            &marek,
            "POST",
            &format!("/docs/documents/{doc}/updates?client=m"),
            Some(b"u1".to_vec()),
            false,
        );
        // A commenter may send updates, not checkpoints.
        let (status, _) = post(
            &ana,
            &format!("/docs/documents/{doc}/checkpoint"),
            json!({"seq": 1, "state": B64.encode(b"x"), "doc": first}),
        );
        assert_eq!(403, status, "{name}");
        let (status, _) = post(
            &marek,
            &format!("/docs/documents/{doc}/checkpoint"),
            json!({"seq": 1, "state": B64.encode(b"s1"), "doc": first}),
        );
        assert_eq!(200, status, "{name}");

        // Olena, then Ana; Olena's second click finds her step decided.
        let (status, review) = post(
            &marek,
            &format!("/docs/documents/{doc}/reviews"),
            json!({"steps": [{"email": "olena@ministry.example"}, {"email": "ana@ministry.example"}]}),
        );
        assert_eq!(200, status, "{name}: {review}");
        let r = review["id"].as_str().unwrap().to_string();
        // Edited after sending: the reviewer still sees what was sent.
        call(
            &client,
            &marek,
            "POST",
            &format!("/docs/documents/{doc}/updates?client=m"),
            Some(b"u2".to_vec()),
            false,
        );
        let later = json!({"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "Rota changed later."}]}]});
        post(
            &marek,
            &format!("/docs/documents/{doc}/checkpoint"),
            json!({"seq": 2, "state": B64.encode(b"s2"), "doc": later}),
        );
        let (_, sent) = call(
            &client,
            &olena,
            "GET",
            &format!("/docs/reviews/{r}/document"),
            None,
            false,
        );
        assert_eq!(
            (json!(first), json!(true)),
            (sent["doc"].clone(), sent["edited"].clone()),
            "{name}: {sent}"
        );
        assert_eq!(
            200,
            post(
                &olena,
                &format!("/docs/reviews/{r}/decide"),
                json!({"approve": true})
            )
            .0,
            "{name}"
        );
        assert_eq!(
            403,
            post(
                &olena,
                &format!("/docs/reviews/{r}/decide"),
                json!({"approve": true})
            )
            .0,
            "{name}"
        );

        // Ana leaves while it is her turn: nobody is left, so it is approved.
        let ana_id = id_of("ana@ministry.example");
        ortus_core::runtime::block_on(async {
            let mut tx = instance.store.begin().await.unwrap();
            for app in instance.apps.iter() {
                app.forget_user(
                    tx.as_mut(),
                    &ana_id,
                    &ortus_core::retention::Rules::default(),
                )
                .await
                .unwrap();
            }
            tx.commit().await.unwrap();
        });
        let (_, after) = call(
            &client,
            &marek,
            "GET",
            &format!("/docs/reviews/{r}"),
            None,
            false,
        );
        assert_eq!(json!("approved"), after["state"], "{name}: {after}");
        assert_eq!(
            json!("skipped"),
            after["steps"][1]["state"],
            "{name}: {after}"
        );

        // A new route is withdrawn; its reviewer can no longer decide.
        let (_, again) = post(
            &marek,
            &format!("/docs/documents/{doc}/reviews"),
            json!({"steps": [{"email": "olena@ministry.example"}]}),
        );
        let r2 = again["id"].as_str().unwrap().to_string();
        assert_eq!(
            403,
            post(&olena, &format!("/docs/reviews/{r2}/cancel"), json!({})).0,
            "{name}"
        );
        let (status, gone) = post(&marek, &format!("/docs/reviews/{r2}/cancel"), json!({}));
        assert_eq!(
            (200, json!("cancelled")),
            (status, gone["state"].clone()),
            "{name}: {gone}"
        );
        assert_ne!(
            200,
            post(
                &olena,
                &format!("/docs/reviews/{r2}/decide"),
                json!({"approve": true})
            )
            .0,
            "{name}"
        );
        // Strangers' addresses and people without access read alike.
        let (_, nobody) = post(
            &marek,
            &format!("/docs/documents/{doc}/reviews"),
            json!({"steps": [{"email": "nobody@ministry.example"}]}),
        );
        let (_, outsider) = post(
            &marek,
            &format!("/docs/documents/{doc}/reviews"),
            json!({"steps": [{"email": "sam@ministry.example"}]}),
        );
        assert!(
            nobody.to_string().contains("cannot open"),
            "{name}: {nobody}"
        );
        assert!(
            outsider.to_string().contains("cannot open"),
            "{name}: {outsider}"
        );

        // The drive deletes it for good: the sweep forgets what docs kept.
        items.0.lock().unwrap().remove(&doc);
        ortus_core::runtime::block_on(ortus_docs::sweep(&instance)).unwrap();
        let left = ortus_core::runtime::block_on(instance.store.query(
            "SELECT COUNT(*) FROM docs_snapshots WHERE doc_id = $1",
            &[doc.as_str().into()],
        ))
        .unwrap();
        assert_eq!(Some(0), left[0].int(0), "{name}");
    }
}

/// Signs by appending a marker (the real signing is the approvals app's).
#[derive(Default)]
struct FakeSigning;

impl ortus_core::interfaces::Signing for FakeSigning {
    fn sign<'a>(
        &'a self,
        user: &'a str,
        pdf: &'a [u8],
        reason: &'a str,
    ) -> BoxFuture<'a, Result<Vec<u8>, String>> {
        let mut out = pdf.to_vec();
        out.extend_from_slice(format!("\n%signed-by {user} ({reason})\n").as_bytes());
        Box::pin(async move { Ok(out) })
    }
    fn verify<'a>(
        &'a self,
        _: &'a [u8],
    ) -> BoxFuture<'a, Result<Vec<ortus_core::interfaces::SignatureCheck>, String>> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

/// A filed record: title, case, PDF, readers.
type Filed = (String, Option<String>, Vec<u8>, Vec<String>);

#[derive(Default)]
struct FakeRecords(Mutex<Vec<Filed>>);

impl ortus_core::interfaces::Records for FakeRecords {
    fn file<'a>(
        &'a self,
        r: ortus_core::interfaces::NewRecord<'a>,
    ) -> BoxFuture<'a, Result<ItemRef, String>> {
        self.0.lock().unwrap().push((
            r.title.to_string(),
            r.case.map(str::to_string),
            r.pdf.to_vec(),
            r.readers.to_vec(),
        ));
        Box::pin(async {
            Ok(ItemRef {
                app: "records".into(),
                id: "r1".into(),
                path: "/records?record=r1".into(),
            })
        })
    }
}

struct FakeApprovals(Arc<FakeSigning>, Arc<FakeRecords>);

impl App for FakeApprovals {
    fn info(&self) -> AppInfo {
        AppInfo {
            id: "approvals",
            group: Group::Create,
            path: "/approvals",
            order: 3,
        }
    }
    fn provide(&self, _: &Arc<Instance>, services: &ortus_core::services::Services) {
        let signing: Arc<dyn ortus_core::interfaces::Signing> = self.0.clone();
        services.provide("approvals", signing);
        let records: Arc<dyn ortus_core::interfaces::Records> = self.1.clone();
        services.provide("approvals", records);
    }
}

/// A route that signs: a PDF of the version sent, each signer adds their
/// signature (after confirming who they are when their sign-in is old),
/// an approver only approves, and at the end the signed PDF is filed to
/// the case with the route's people as its readers.
#[test]
fn a_route_signs_the_pdf_and_files_it_to_the_case() {
    for (name, base, _keep) in common::installations() {
        let items = Arc::new(Items::default());
        let records = Arc::new(FakeRecords::default());
        let mut apps = ortus_docs::apps();
        apps.push(Arc::new(FakeDrive(Arc::clone(&items))));
        apps.push(Arc::new(FakeApprovals(
            Arc::new(FakeSigning),
            Arc::clone(&records),
        )));
        let instance = ortus_core::instance::testing_store::instance(Arc::clone(&base.store), apps);
        for app in instance.apps.clone() {
            app.provide(&instance, &instance.services);
        }
        let client = TestClient::new(ortus_core::app(Arc::clone(&instance)));
        let marek = signed_in(&instance, "marek@ministry.example", Role::Member);
        let olena = signed_in(&instance, "olena@ministry.example", Role::Member);
        let kasia = signed_in(&instance, "katarzyna@ministry.example", Role::Member);
        let id_of = |e: &str| {
            ortus_core::runtime::block_on(ortus_core::auth::accounts::by_email(
                instance.store.as_ref(),
                e,
            ))
            .unwrap()
            .unwrap()
            .id
        };
        let post = |token: &str, path: &str, v: Value| {
            call(
                &client,
                token,
                "POST",
                path,
                Some(v.to_string().into_bytes()),
                true,
            )
        };
        let (_, made) = post(
            &marek,
            "/docs/documents",
            json!({"name": "Flood response plan 2026"}),
        );
        let doc = made["id"].as_str().unwrap().to_string();
        items.0.lock().unwrap().get_mut(&doc).unwrap().2.extend([
            (id_of("olena@ministry.example"), "view".to_string()),
            (id_of("katarzyna@ministry.example"), "view".to_string()),
        ]);
        call(
            &client,
            &marek,
            "POST",
            &format!("/docs/documents/{doc}/updates?client=m"),
            Some(b"u1".to_vec()),
            false,
        );
        let structure = json!({"type": "doc", "content": [{"type": "heading", "attrs": {"level": 1}, "content": [{"type": "text", "text": "Flood response plan 2026"}]}, {"type": "paragraph", "content": [{"type": "text", "text": "Approved for use by all districts."}]}]});
        post(
            &marek,
            &format!("/docs/documents/{doc}/checkpoint"),
            json!({"seq": 1, "state": B64.encode(b"s1"), "doc": structure}),
        );
        assert_eq!(
            400,
            post(
                &marek,
                &format!("/docs/documents/{doc}/reviews"),
                json!({"steps": [{"email": "olena@ministry.example", "kind": "veto"}]})
            )
            .0,
            "{name}"
        );
        // An open suggestion: nothing is sent until it is settled.
        call(
            &client,
            &marek,
            "POST",
            &format!("/docs/documents/{doc}/updates?client=m"),
            Some(b"u2".to_vec()),
            false,
        );
        let suggested = json!({"type": "doc", "content": [{"type": "paragraph", "content": [{"type": "text", "text": "not ", "marks": [{"type": "deletion", "attrs": {"id": "s1", "author": "Ana"}}]}]}]});
        post(
            &marek,
            &format!("/docs/documents/{doc}/checkpoint"),
            json!({"seq": 2, "state": B64.encode(b"s2"), "doc": suggested}),
        );
        assert_eq!(
            409,
            post(
                &marek,
                &format!("/docs/documents/{doc}/reviews"),
                json!({"steps": [{"email": "olena@ministry.example"}]})
            )
            .0,
            "{name}"
        );
        call(
            &client,
            &marek,
            "POST",
            &format!("/docs/documents/{doc}/updates?client=m"),
            Some(b"u3".to_vec()),
            false,
        );
        post(
            &marek,
            &format!("/docs/documents/{doc}/checkpoint"),
            json!({"seq": 3, "state": B64.encode(b"s3"), "doc": structure}),
        );
        let (status, route) = post(
            &marek,
            &format!("/docs/documents/{doc}/reviews"),
            json!({"case": "2026/EM/0114", "steps": [
                {"email": "marek@ministry.example", "title": "Author signs", "kind": "sign"},
                {"email": "olena@ministry.example", "title": "Logistics review"},
                {"email": "katarzyna@ministry.example", "title": "Director signs", "kind": "sign"},
            ]}),
        );
        assert_eq!(200, status, "{name}: {route}");
        let r = route["id"].as_str().unwrap().to_string();
        assert_eq!(
            (json!("2026/EM/0114"), json!(true), json!("sign")),
            (
                route["case"].clone(),
                route["signed"].clone(),
                route["steps"][0]["kind"].clone()
            ),
            "{name}: {route}"
        );
        let pdf = client
            .get(&format!("/api/v1/docs/reviews/{r}/pdf"))
            .header("Authorization", &format!("Bearer {olena}"))
            .send();
        assert_eq!(200, pdf.status(), "{name}");
        assert!(pdf.body_bytes().starts_with(b"%PDF-"), "{name}");

        // Marek signs (a fresh sign-in).
        let (status, after) = post(
            &marek,
            &format!("/docs/reviews/{r}/decide"),
            json!({"approve": true}),
        );
        assert_eq!(
            (200, json!("signed")),
            (status, after["steps"][0]["state"].clone()),
            "{name}: {after}"
        );
        assert_eq!(
            200,
            post(
                &olena,
                &format!("/docs/reviews/{r}/decide"),
                json!({"approve": true})
            )
            .0,
            "{name}"
        );
        // Katarzyna's sign-in is an hour old: she confirms first (the shell's
        // step-up, or her password here).
        ortus_core::runtime::block_on(instance.store.execute(
            "UPDATE core_sessions SET created_at = created_at - 3600000 WHERE user_id = $1",
            &[id_of("katarzyna@ministry.example").as_str().into()],
        ))
        .unwrap();
        let (status, confirm) = post(
            &kasia,
            &format!("/docs/reviews/{r}/decide"),
            json!({"approve": true}),
        );
        assert_eq!(
            (403, json!("step_up")),
            (status, confirm["error"]["code"].clone()),
            "{name}: {confirm}"
        );
        let (status, _) = post(
            &kasia,
            &format!("/docs/reviews/{r}/decide"),
            json!({"approve": true, "password": "wrong"}),
        );
        assert_eq!(403, status, "{name}");
        ortus_core::runtime::block_on(ortus_core::auth::credentials::set_password(
            instance.store.as_ref(),
            &id_of("katarzyna@ministry.example"),
            "correct horse battery",
            ortus_core::program::now_ms(),
        ))
        .unwrap();
        let (status, done) = post(
            &kasia,
            &format!("/docs/reviews/{r}/decide"),
            json!({"approve": true, "password": "correct horse battery"}),
        );
        assert_eq!(
            (200, json!("approved"), json!("/records?record=r1")),
            (status, done["state"].clone(), done["record"].clone()),
            "{name}: {done}"
        );
        // Other systems hear the route is done (approval.done webhooks).
        let done_events = ortus_core::runtime::block_on(instance.store.query(
            "SELECT COUNT(*) FROM core_audit WHERE action = 'docs.review_done'",
            &[],
        ))
        .unwrap();
        assert_eq!(Some(1), done_events[0].int(0), "{name}");

        // Filed once, to the case, signed by both, readable by the route's people.
        let filed = records.0.lock().unwrap().clone();
        assert_eq!(1, filed.len(), "{name}");
        let (title, case, bytes, readers) = &filed[0];
        assert_eq!(
            ("Flood response plan 2026", Some("2026/EM/0114")),
            (title.as_str(), case.as_deref()),
            "{name}"
        );
        let text = String::from_utf8_lossy(bytes);
        assert!(
            text.contains(&format!(
                "signed-by {} (Author signs)",
                id_of("marek@ministry.example")
            )) && text.contains("(Director signs)"),
            "{name}"
        );
        for who in [
            "marek@ministry.example",
            "olena@ministry.example",
            "katarzyna@ministry.example",
        ] {
            assert!(readers.contains(&id_of(who)), "{name}: {who}");
        }
        // The sweep does not file it again.
        ortus_core::runtime::block_on(ortus_docs::sweep(&instance)).unwrap();
        assert_eq!(1, records.0.lock().unwrap().len(), "{name}");
    }
}
