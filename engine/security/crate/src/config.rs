//! Optional `.wrkr.yml` (or `.wrkr.yaml`) at the repo root. Everything has a
//! default; the file is only needed to change behaviour. Only the `security:`
//! section is read here (other wrkr areas read their own sections).
//!
//! ```yaml
//! security:
//!   ignore: [vendor/, "**/generated/**"]
//!   disable_rules: [weak-hash]
//!   min_severity: low        # low | medium | high | critical
//!   fail_on: high            # exit 1 when a finding at/above this is present (default: none)
//!   include_tests: false
//!   dependencies: true
//!   secrets: true
//!   licenses:                # licence policy for shipped (non-dev) dependencies
//!     deny: [GPL-3.0, AGPL-*]  # a finding at high severity
//!     warn: [LGPL-*, MPL-2.0]  # a finding at low severity
//!     include_dev: false
//! ```
//! A small YAML subset is supported (scalars, `[a, b]` lists, `- item` lists).

use crate::git_out;
use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Default, Clone)]
pub struct Config {
    pub ignore: Vec<String>,
    pub disable_rules: Vec<String>,
    pub min_severity: Option<String>,
    pub fail_on: Option<String>,
    pub include_tests: Option<bool>,
    pub dependencies: Option<bool>,
    pub secrets: Option<bool>,
    pub license_deny: Vec<String>,
    pub license_warn: Vec<String>,
    pub license_include_dev: Option<bool>,
}

/// With WRKR_CONFIG_REF (CI sets it to the pull request's base branch) the file as committed there: a pull request cannot
/// loosen its own settings. The same rule as settingsText in engine/config/index.js.
pub fn load(root: &Path) -> Result<Config, String> {
    let at = std::env::var("WRKR_CONFIG_REF").ok().filter(|r| !r.is_empty());
    if let Some(r) = &at {
        if git_out(root, &["rev-parse", "--verify", "--quiet", &format!("{r}^{{commit}}")]).is_none() {
            return Err(format!("cannot read .wrkr.yml from {r}: that git ref is not here (fetch it first)"));
        }
    }
    let read = |name: &str| match &at {
        Some(r) => git_out(root, &["show", &format!("{r}:./{name}")]),
        None => std::fs::read_to_string(root.join(name)).ok(),
    };
    Ok([".wrkr.yml", ".wrkr.yaml"].iter().find_map(|n| read(n)).map(|t| parse(&t)).unwrap_or_default())
}

fn scalar(s: &str) -> String {
    let s = s.split(" #").next().unwrap_or(s).trim();
    s.trim_matches('"').trim_matches('\'').to_string()
}

fn list(s: &str) -> Vec<String> {
    let s = s.trim().trim_start_matches('[').trim_end_matches(']');
    s.split(',').map(scalar).filter(|x| !x.is_empty()).collect()
}

pub fn parse(t: &str) -> Config {
    let mut kv: HashMap<String, Vec<String>> = HashMap::new();
    let mut in_sec = false;
    let mut sec_indent = 0usize;
    let mut cur_key: Option<String> = None;
    // a key with no value at section level that holds nested keys (licenses:)
    let mut parent: Option<String> = None;
    for raw in t.lines() {
        if raw.trim().is_empty() || raw.trim_start().starts_with('#') {
            continue;
        }
        let indent = raw.len() - raw.trim_start().len();
        let l = raw.trim();
        if indent == 0 {
            in_sec = l.starts_with("security:");
            cur_key = None;
            parent = None;
            sec_indent = 0;
            continue;
        }
        if !in_sec {
            continue;
        }
        if sec_indent == 0 {
            sec_indent = indent;
        }
        if let Some(item) = l.strip_prefix("- ") {
            if let Some(k) = &cur_key {
                kv.entry(k.clone()).or_default().push(scalar(item));
            }
            continue;
        }
        let nested = indent > sec_indent && parent.is_some() && l.contains(':');
        if indent == sec_indent || nested {
            if indent == sec_indent {
                parent = None;
            }
            if let Some((k, v)) = l.split_once(':') {
                let k = match (&parent, nested) {
                    (Some(p), true) => format!("{p}.{}", k.trim()),
                    _ => k.trim().to_string(),
                };
                if indent == sec_indent && v.trim().is_empty() {
                    parent = Some(k.clone());
                }
                let v = v.trim();
                if v.is_empty() {
                    cur_key = Some(k.clone());
                    kv.entry(k).or_default();
                } else if v.starts_with('[') {
                    kv.insert(k, list(v));
                    cur_key = None;
                } else {
                    kv.insert(k, vec![scalar(v)]);
                    cur_key = None;
                }
            }
        }
    }
    let one = |k: &str| kv.get(k).and_then(|v| v.first().cloned());
    let b = |k: &str| one(k).map(|v| matches!(v.as_str(), "true" | "yes" | "on"));
    Config {
        ignore: kv.get("ignore").cloned().unwrap_or_default(),
        disable_rules: kv.get("disable_rules").cloned().unwrap_or_default(),
        min_severity: one("min_severity"),
        fail_on: one("fail_on"),
        include_tests: b("include_tests"),
        dependencies: b("dependencies"),
        secrets: b("secrets"),
        license_deny: kv.get("licenses.deny").or(kv.get("license_deny")).cloned().unwrap_or_default(),
        license_warn: kv.get("licenses.warn").or(kv.get("license_warn")).cloned().unwrap_or_default(),
        license_include_dev: b("licenses.include_dev"),
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn parses_section() {
        let c = super::parse("review:\n  x: 1\nsecurity:\n  ignore:\n    - vendor/\n    - \"gen/**\"\n  disable_rules: [weak-hash, weak-crypto]\n  fail_on: high # comment\n  dependencies: false\n");
        assert_eq!(c.ignore, vec!["vendor/", "gen/**"]);
        assert_eq!(c.disable_rules, vec!["weak-hash", "weak-crypto"]);
        assert_eq!(c.fail_on.as_deref(), Some("high"));
        assert_eq!(c.dependencies, Some(false));
        let l = super::parse("security:\n  fail_on: high\n  licenses:\n    deny: [GPL-3.0, \"AGPL-*\"]\n    warn:\n      - LGPL-*\n    include_dev: true\n  secrets: false\n");
        assert_eq!(l.license_deny, vec!["GPL-3.0", "AGPL-*"]);
        assert_eq!(l.license_warn, vec!["LGPL-*"]);
        assert_eq!(l.license_include_dev, Some(true));
        assert_eq!(l.secrets, Some(false));
        assert_eq!(l.fail_on.as_deref(), Some("high"));
    }
}
