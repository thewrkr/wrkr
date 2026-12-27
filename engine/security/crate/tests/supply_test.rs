//! Supply chain on an offline fixture: canned OSV and deps.dev answers stand in
//! for the network (WRKR_OSV_DIR, WRKR_DEPSDEV_DIR).

use std::path::PathBuf;
use std::process::Command;
use wrkr_security::model::{Confidence, Report, Severity};
use wrkr_security::{config, scan, supply, Options};

fn fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/supply")
}

fn run() -> Report {
    let root = fixture().join("app");
    // SAFETY: set before any thread of this test binary reads them; both tests set the same values.
    unsafe {
        std::env::set_var("WRKR_OSV_DIR", fixture().join("osv"));
        std::env::set_var("WRKR_DEPSDEV_DIR", fixture().join("depsdev"));
    }
    let cfg = config::load(&root).unwrap();
    let mut o = Options::new(root);
    o.code = false;
    o.secrets = false;
    o.license_policy = supply::LicensePolicy { deny: cfg.license_deny, warn: cfg.license_warn, include_dev: false };
    scan(&o).expect("scan")
}

#[test]
fn supply_chain_end_to_end() {
    let r = run();
    let all: Vec<String> = r.findings.iter().map(|f| format!("{} {} {:?}", f.rule, f.title, f.confidence)).collect();
    let low: Vec<String> = r.unreachable.iter().map(|f| format!("{} {}", f.rule, f.title)).collect();
    let find = |rule: &str, pkg: &str| r.findings.iter().find(|f| f.rule == rule && f.dependency.as_ref().is_some_and(|d| d.package == pkg));

    // malicious package (OSV MAL- advisory)
    let mal = find("malicious-package", "flatmap-stream").unwrap_or_else(|| panic!("{all:#?}"));
    assert_eq!(mal.severity, Severity::Critical);
    assert_eq!(mal.confidence, Confidence::Verified);

    // typosquat by name distance
    let ts = find("typosquat-suspect", "lodahs").unwrap_or_else(|| panic!("{all:#?}"));
    assert!(ts.title.contains("lodash"), "{}", ts.title);
    assert!(find("typosquat-suspect", "lodash").is_none() && find("typosquat-suspect", "minimist").is_none(), "{all:#?}");

    // licence policy: GPL-3.0 denied, LGPL warned (the OR lets you pick LGPL), dev-only GPL tool ignored
    assert_eq!(find("license-denied", "sharelib").unwrap_or_else(|| panic!("{all:#?}")).severity, Severity::High);
    assert_eq!(find("license-warn", "lgpl-ui").unwrap_or_else(|| panic!("{all:#?}")).severity, Severity::Low);
    assert!(find("license-denied", "lgpl-ui").is_none(), "{all:#?}");
    assert!(!r.findings.iter().any(|f| f.dependency.as_ref().is_some_and(|d| d.package == "gpl-devtool")), "{all:#?}");

    // function-level reachability: lodash's vulnerable `template` is called -> reachable, with the call site
    let lo = find("vulnerable-dependency", "lodash").unwrap_or_else(|| panic!("{all:#?}"));
    assert_eq!(lo.confidence, Confidence::Reachable);
    let d = lo.dependency.as_ref().unwrap();
    assert_eq!(d.vulnerable_functions, vec!["template"]);
    assert_eq!(d.call_sites, vec!["server.js:10 (in top-level code)", "server.js:11 (in top-level code)"]);
    assert_eq!(d.license.as_deref(), Some("MIT"));
    // minimist is imported, but the vulnerable setKey (named in structured OSV data) is never called -> unreachable list
    assert!(find("vulnerable-dependency", "minimist").is_none(), "{all:#?}");
    let mm = r.unreachable.iter().find(|f| f.dependency.as_ref().is_some_and(|d| d.package == "minimist")).unwrap_or_else(|| panic!("{low:#?}"));
    assert!(mm.message.contains("no code that runs uses"), "{}", mm.message);

    // licences known for every dependency (lockfile, then deps.dev for uuid)
    assert!(r.notes.iter().any(|n| n.starts_with("licences: 9 of 9")), "{:?}", r.notes);
}

#[test]
fn offline_still_checks_licences_and_names() {
    let root = fixture().join("app");
    unsafe {
        std::env::set_var("WRKR_DEPSDEV_DIR", fixture().join("depsdev"));
    }
    let cfg = config::load(&root).unwrap();
    let mut o = Options::new(root);
    o.code = false;
    o.secrets = false;
    o.offline = true;
    o.license_policy = supply::LicensePolicy { deny: cfg.license_deny, warn: cfg.license_warn, include_dev: false };
    let r = scan(&o).expect("scan");
    let rules: Vec<&str> = r.findings.iter().map(|f| f.rule.as_str()).collect();
    assert!(rules.contains(&"license-denied") && rules.contains(&"typosquat-suspect"), "{rules:?}");
    assert!(!rules.contains(&"vulnerable-dependency") && !rules.contains(&"malicious-package"), "{rules:?}");
    assert!(r.notes.iter().any(|n| n.contains("skipped (--offline)")), "{:?}", r.notes);
}

#[test]
fn sbom_cli_cyclonedx_and_spdx() {
    let exe = env!("CARGO_BIN_EXE_wrkr-security");
    let app = fixture().join("app");
    for fmt in ["cyclonedx", "spdx"] {
        let out = Command::new(exe).args(["sbom", app.to_str().unwrap(), "--format", fmt]).env("WRKR_DEPSDEV_DIR", fixture().join("depsdev")).output().expect("run");
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let v: serde_json::Value = serde_json::from_slice(&out.stdout).expect("json");
        if fmt == "cyclonedx" {
            assert_eq!(v["bomFormat"], "CycloneDX");
            let comps = v["components"].as_array().unwrap();
            assert_eq!(comps.len(), 9);
            let lo = comps.iter().find(|c| c["name"] == "lodash").unwrap();
            assert_eq!(lo["purl"], "pkg:npm/lodash@4.17.15");
            assert_eq!(lo["licenses"][0]["license"]["id"], "MIT");
            let uuid = comps.iter().find(|c| c["name"] == "uuid").unwrap();
            assert_eq!(uuid["licenses"][0]["license"]["id"], "MIT", "licence from deps.dev");
            assert_eq!(comps.iter().find(|c| c["name"] == "jest").unwrap()["scope"], "optional");
            assert_eq!(v["dependencies"][0]["dependsOn"].as_array().unwrap().len(), 9);
        } else {
            assert_eq!(v["spdxVersion"], "SPDX-2.3");
            let pk = v["packages"].as_array().unwrap();
            assert_eq!(pk.len(), 10, "root + 9");
            let lgpl = pk.iter().find(|p| p["name"] == "lgpl-ui").unwrap();
            assert_eq!(lgpl["licenseDeclared"], "(LGPL-2.1-only OR GPL-3.0-only)");
            assert!(pk.iter().all(|p| p["SPDXID"].as_str().unwrap().starts_with("SPDXRef-")));
        }
    }
    let bad = Command::new(exe).args(["sbom", app.to_str().unwrap(), "--format", "xml"]).output().unwrap();
    assert_eq!(bad.status.code(), Some(2));
}
