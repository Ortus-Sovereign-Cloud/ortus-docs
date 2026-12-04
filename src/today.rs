//! Docs on the start page (core's Today): reviews where it is the
//! person's turn (approve or sign, with the step's due time), documents
//! with open comments assigned to them, and the documents they edited
//! lately. Only documents they may still open.

use ortus_core::instance::Instance;
use ortus_core::today::{Item, Today};

pub async fn today(instance: &Instance, user: &str, _now: i64) -> Result<Today, String> {
    let s = instance.store.as_ref();
    let e = |e: ortus_core::storage::StoreError| e.to_string();
    let name = |doc: String| async move {
        crate::api::document(instance, user, &doc, "view")
            .await
            .ok()
            .map(|i| i.name)
    };
    let mut today = Today::default();
    for r in s
        .query(
            "SELECT r.id, r.doc_id, r.created_by, r.created_at, st.due_at, st.kind FROM docs_reviews r JOIN docs_review_steps st ON st.review_id = r.id WHERE st.user_id = $1 AND st.state = 'current' AND r.state = 'open' ORDER BY r.created_at DESC LIMIT 20",
            &[user.into()],
        )
        .await
        .map_err(e)?
    {
        let Some(title) = name(r.text(1).unwrap_or_default().to_string()).await else {
            continue;
        };
        today.needs.push(Item {
            kind: if r.text(5) == Some("sign") { "review" } else { "approval" }.into(),
            title,
            detail: crate::review::name_of(instance, r.text(2).unwrap_or_default()).await,
            at: r.int(3).unwrap_or(0),
            due: r.int(4),
            path: format!("/docs?review={}", r.text(0).unwrap_or_default()),
            count: None,
        });
    }
    for r in s
        .query(
            "SELECT doc_id, COUNT(*), MAX(created_at) FROM docs_comments WHERE assigned_to = $1 AND resolved = 0 GROUP BY doc_id ORDER BY MAX(created_at) DESC LIMIT 10",
            &[user.into()],
        )
        .await
        .map_err(e)?
    {
        let doc = r.text(0).unwrap_or_default().to_string();
        let Some(title) = name(doc.clone()).await else {
            continue;
        };
        today.needs.push(Item {
            kind: "comments".into(),
            title,
            detail: String::new(),
            at: r.int(2).unwrap_or(0),
            due: None,
            path: format!("/docs?doc={doc}"),
            count: r.int(1),
        });
    }
    for r in s
        .query(
            "SELECT doc_id, MAX(at) FROM docs_updates WHERE user_id = $1 GROUP BY doc_id ORDER BY MAX(at) DESC LIMIT 8",
            &[user.into()],
        )
        .await
        .map_err(e)?
    {
        let doc = r.text(0).unwrap_or_default().to_string();
        let Some(title) = name(doc.clone()).await else {
            continue;
        };
        today.recent.push(Item {
            kind: "document".into(),
            title,
            detail: String::new(),
            at: r.int(1).unwrap_or(0),
            due: None,
            path: format!("/docs?doc={doc}"),
            count: None,
        });
        if today.recent.len() == 4 {
            break;
        }
    }
    Ok(today)
}
