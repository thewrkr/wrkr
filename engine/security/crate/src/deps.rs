//! Vulnerable dependencies (OSV.dev) and whether your code reaches them.
//!
//! Versions come from lockfiles when present (exact), else pinned manifest
//! entries. Reachability is decided conservatively:
//! - imported by first-party code (direct dep)          -> reachable
//! - pulled in by a direct dep that is imported         -> suspected
//! - dev-only, or never imported (directly or via a
//!   dependency that is imported)                       -> unreachable list
//! When we cannot tell (ecosystem without import mapping), it stays in the
//! main list as suspected: we would rather show it than hide a real issue.

use serde_json::{json, Value};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone)]
pub struct Dep {
    pub ecosystem: String,
    pub name: String,
    pub version: String,
    pub manifest: String,
    pub dev: bool,
    pub direct: bool,
    /// direct deps that (transitively) pull this one in; empty for direct deps / unknown
    pub parents: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct Advisory {
    pub id: String,
    pub aliases: Vec<String>,
    pub summary: String,
    pub severity: String,
    pub fixed: Option<String>,
    /// OSV "MAL-" advisory: the package itself is malware, not a bug in it.
    pub malicious: bool,
    /// Vulnerable functions named by the advisory, and whether they came from
    /// structured OSV fields (true) or from its text (false).
    pub symbols: Vec<String>,
    pub symbols_structured: bool,
}

fn rel(root: &Path, p: &Path) -> String {
    p.strip_prefix(root).unwrap_or(p).to_string_lossy().replace('\\', "/")
}

pub fn collect(root: &Path, files: &[PathBuf]) -> Vec<Dep> {
    let mut deps: Vec<Dep> = Vec::new();
    let mut have_lock: HashSet<PathBuf> = HashSet::new();
    let mut nuget_locked: HashSet<PathBuf> = HashSet::new();
    for p in files {
        let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let dir = p.parent().unwrap_or(root).to_path_buf();
        let Ok(text) = std::fs::read_to_string(p) else { continue };
        match name {
            "package-lock.json" | "npm-shrinkwrap.json" => {
                have_lock.insert(dir.join("package.json"));
                deps.extend(npm_lock(&text, &rel(root, p)));
            }
            "poetry.lock" => {
                have_lock.insert(dir.join("pyproject.toml"));
                deps.extend(poetry_lock(&text, &rel(root, p)));
            }
            "Pipfile.lock" => {
                have_lock.insert(dir.join("Pipfile"));
                deps.extend(pipfile_lock(&text, &rel(root, p)));
            }
            "Cargo.lock" => deps.extend(cargo_lock(&text, &rel(root, p))),
            "packages.lock.json" => {
                nuget_locked.insert(dir.clone());
                deps.extend(nuget_lock(&text, &rel(root, p)));
            }
            _ => {}
        }
    }
    for p in files {
        if have_lock.contains(p) {
            continue;
        }
        let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
        if is_nuget_manifest(name) {
            if nuget_locked.contains(&p.parent().unwrap_or(root).to_path_buf()) {
                continue;
            }
            if let Ok(text) = std::fs::read_to_string(p) {
                deps.extend(nuget_manifest(&text, &rel(root, p)));
            }
            continue;
        }
        if !matches!(name, "package.json" | "requirements.txt" | "pom.xml" | "go.mod" | "build.gradle" | "build.gradle.kts" | "Pipfile" | "pyproject.toml" | "Gemfile" | "composer.json") {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(p) else { continue };
        let Ok(list) = crate::manifest::parse_manifest(p, &text) else { continue };
        for d in list {
            let v = d.version.trim().trim_start_matches(['^', '~', '=', 'v', '>']).trim_start_matches('=').trim().to_string();
            if v.is_empty() || v == "*" || v.contains(' ') || v.contains("||") || v.starts_with('$') || !v.chars().next().unwrap_or('x').is_ascii_digit() {
                continue;
            }
            deps.push(Dep { ecosystem: d.ecosystem, name: d.name, version: v, manifest: rel(root, p), dev: d.dev_only, direct: true, parents: vec![] });
        }
    }
    let mut seen = HashSet::new();
    deps.retain(|d| seen.insert((d.ecosystem.clone(), d.name.clone(), d.version.clone(), d.manifest.clone())));
    deps
}

fn npm_lock(text: &str, manifest: &str) -> Vec<Dep> {
    let Ok(v) = serde_json::from_str::<Value>(text) else { return vec![] };
    let mut out = Vec::new();
    let Some(pk) = v.get("packages").and_then(|p| p.as_object()) else { return out };
    let root = pk.get("").cloned().unwrap_or(json!({}));
    let mut direct: HashSet<String> = HashSet::new();
    for sec in ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] {
        if let Some(o) = root.get(sec).and_then(|x| x.as_object()) {
            direct.extend(o.keys().cloned());
        }
    }
    // dependency edges for parent attribution
    let mut edges: HashMap<String, Vec<String>> = HashMap::new();
    for (path, info) in pk {
        let Some(name) = path.rsplit("node_modules/").next().filter(|_| !path.is_empty()) else { continue };
        let mut kids = Vec::new();
        for sec in ["dependencies", "optionalDependencies", "peerDependencies"] {
            if let Some(o) = info.get(sec).and_then(|x| x.as_object()) {
                kids.extend(o.keys().cloned());
            }
        }
        edges.entry(name.to_string()).or_default().extend(kids);
    }
    let mut parent_of: HashMap<String, BTreeMap<String, ()>> = HashMap::new();
    for d in &direct {
        let mut stack = vec![d.clone()];
        let mut seen = HashSet::new();
        while let Some(x) = stack.pop() {
            if !seen.insert(x.clone()) {
                continue;
            }
            parent_of.entry(x.clone()).or_default().insert(d.clone(), ());
            if let Some(k) = edges.get(&x) {
                stack.extend(k.iter().cloned());
            }
        }
    }
    for (path, info) in pk {
        if path.is_empty() || !path.contains("node_modules/") {
            continue;
        }
        let name = path.rsplit("node_modules/").next().unwrap().to_string();
        let Some(ver) = info.get("version").and_then(|x| x.as_str()) else { continue };
        if info.get("link").and_then(|x| x.as_bool()) == Some(true) {
            continue;
        }
        let dev = info.get("dev").and_then(|x| x.as_bool()).unwrap_or(false) || info.get("devOptional").and_then(|x| x.as_bool()).unwrap_or(false);
        let is_direct = direct.contains(&name) && path == &format!("node_modules/{name}");
        let parents = if is_direct { vec![] } else { parent_of.get(&name).map(|m| m.keys().cloned().collect()).unwrap_or_default() };
        out.push(Dep { ecosystem: "npm".into(), name, version: ver.to_string(), manifest: manifest.to_string(), dev, direct: is_direct, parents });
    }
    out
}

fn poetry_lock(text: &str, manifest: &str) -> Vec<Dep> {
    let Ok(t) = text.parse::<toml::Table>() else { return vec![] };
    let mut out = Vec::new();
    if let Some(arr) = t.get("package").and_then(|p| p.as_array()) {
        for p in arr {
            let (Some(n), Some(v)) = (p.get("name").and_then(|x| x.as_str()), p.get("version").and_then(|x| x.as_str())) else { continue };
            let cat = p.get("category").and_then(|x| x.as_str()).unwrap_or("main");
            out.push(Dep { ecosystem: "PyPI".into(), name: n.into(), version: v.into(), manifest: manifest.into(), dev: cat == "dev", direct: false, parents: vec![] });
        }
    }
    out
}

fn pipfile_lock(text: &str, manifest: &str) -> Vec<Dep> {
    let Ok(v) = serde_json::from_str::<Value>(text) else { return vec![] };
    let mut out = Vec::new();
    for (sec, dev) in [("default", false), ("develop", true)] {
        if let Some(o) = v.get(sec).and_then(|x| x.as_object()) {
            for (n, info) in o {
                if let Some(ver) = info.get("version").and_then(|x| x.as_str()) {
                    out.push(Dep { ecosystem: "PyPI".into(), name: n.clone(), version: ver.trim_start_matches("==").into(), manifest: manifest.into(), dev, direct: false, parents: vec![] });
                }
            }
        }
    }
    out
}

fn cargo_lock(text: &str, manifest: &str) -> Vec<Dep> {
    let Ok(t) = text.parse::<toml::Table>() else { return vec![] };
    let mut out = Vec::new();
    if let Some(arr) = t.get("package").and_then(|p| p.as_array()) {
        for p in arr {
            if p.get("source").is_none() {
                continue; // workspace member
            }
            let (Some(n), Some(v)) = (p.get("name").and_then(|x| x.as_str()), p.get("version").and_then(|x| x.as_str())) else { continue };
            out.push(Dep { ecosystem: "crates.io".into(), name: n.into(), version: v.into(), manifest: manifest.into(), dev: false, direct: false, parents: vec![] });
        }
    }
    out
}

fn is_nuget_manifest(name: &str) -> bool {
    let l = name.to_ascii_lowercase();
    l.ends_with(".csproj") || l.ends_with(".fsproj") || l.ends_with(".vbproj") || l == "directory.packages.props" || l == "packages.config"
}

/// NuGet lock file: {"dependencies": {"net8.0": {"Pkg": {"type": "Direct", "resolved": "1.2.3"}}}}
fn nuget_lock(text: &str, manifest: &str) -> Vec<Dep> {
    let Ok(v) = serde_json::from_str::<Value>(text) else { return vec![] };
    let mut out = Vec::new();
    let Some(frameworks) = v.get("dependencies").and_then(|d| d.as_object()) else { return out };
    for pkgs in frameworks.values() {
        let Some(pkgs) = pkgs.as_object() else { continue };
        for (name, info) in pkgs {
            let ty = info.get("type").and_then(|t| t.as_str()).unwrap_or("");
            if ty == "Project" {
                continue;
            }
            let Some(ver) = info.get("resolved").and_then(|r| r.as_str()) else { continue };
            out.push(Dep { ecosystem: "NuGet".into(), name: name.clone(), version: ver.into(), manifest: manifest.into(), dev: false, direct: ty == "Direct", parents: vec![] });
        }
    }
    out
}

/// .csproj / .fsproj / Directory.Packages.props / packages.config package entries with a fixed version.
fn nuget_manifest(text: &str, manifest: &str) -> Vec<Dep> {
    use regex::Regex;
    use std::sync::OnceLock;
    static RE: OnceLock<[Regex; 3]> = OnceLock::new();
    let res = RE.get_or_init(|| {
        [
            // <PackageReference Include="X" Version="1.2.3" />  (also PackageVersion, Update=)
            Regex::new(r#"(?is)<Package(?:Reference|Version)\s[^>]*?(?:Include|Update)\s*=\s*"([^"]+)"[^>]*?\sVersion\s*=\s*"([^"]+)""#).unwrap(),
            // <PackageReference Include="X"><Version>1.2.3</Version></PackageReference>
            Regex::new(r#"(?is)<PackageReference\s[^>]*?Include\s*=\s*"([^"]+)"[^>/]*>\s*<Version>\s*([^<\s]+)\s*</Version>"#).unwrap(),
            // packages.config: <package id="X" version="1.2.3" />
            Regex::new(r#"(?is)<package\s[^>]*?id\s*=\s*"([^"]+)"[^>]*?\sversion\s*=\s*"([^"]+)""#).unwrap(),
        ]
    });
    let mut out = Vec::new();
    for re in res.iter() {
        for c in re.captures_iter(text) {
            let v = c[2].trim().trim_start_matches('[').trim_end_matches(']').to_string();
            if v.is_empty() || v.contains(',') || v.contains('*') || v.starts_with('$') || !v.chars().next().unwrap_or('x').is_ascii_digit() {
                continue;
            }
            out.push(Dep { ecosystem: "NuGet".into(), name: c[1].to_string(), version: v, manifest: manifest.into(), dev: false, direct: true, parents: vec![] });
        }
    }
    out
}

fn cache_dir() -> PathBuf {
    cache_root().join("osv")
}

/// wrkr's cache folder (WRKR_CACHE_DIR, else XDG_CACHE_HOME/wrkr, else ~/.cache/wrkr).
pub fn cache_root() -> PathBuf {
    let base = std::env::var_os("WRKR_CACHE_DIR").map(PathBuf::from).or_else(|| {
        std::env::var_os("XDG_CACHE_HOME").map(PathBuf::from).or_else(|| std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(|h| PathBuf::from(h).join(".cache")))
    });
    base.unwrap_or_else(|| PathBuf::from(".")).join("wrkr")
}

/// Canned OSV answers for tests: WRKR_OSV_DIR/query.json maps "eco/name@version"
/// to advisory ids; WRKR_OSV_DIR/vulns/<id>.json holds each advisory.
fn osv_fixture(dir: &Path, deps: &[Dep]) -> (Vec<Vec<String>>, HashMap<String, Value>) {
    let q: HashMap<String, Vec<String>> = std::fs::read_to_string(dir.join("query.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    let ids: Vec<Vec<String>> = deps.iter().map(|d| q.get(&format!("{}/{}@{}", d.ecosystem, d.name, d.version)).cloned().unwrap_or_default()).collect();
    let mut details = HashMap::new();
    for id in ids.iter().flatten() {
        let v = std::fs::read_to_string(dir.join("vulns").join(format!("{id}.json"))).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
        details.insert(id.clone(), v);
    }
    (ids, details)
}

fn client() -> Option<reqwest::blocking::Client> {
    crate::install_crypto();
    reqwest::blocking::Client::builder().timeout(std::time::Duration::from_secs(30)).user_agent("wrkr-security").build().ok()
}

/// Query OSV for every dependency. Returns advisories per dep index.
pub fn query_osv(deps: &[Dep]) -> anyhow::Result<Vec<Vec<Advisory>>> {
    if let Some(dir) = std::env::var_os("WRKR_OSV_DIR") {
        let (ids, details) = osv_fixture(Path::new(&dir), deps);
        return Ok(advisories(deps, &ids, &details));
    }
    let c = client().ok_or_else(|| anyhow::anyhow!("http client"))?;
    let mut ids_per_dep: Vec<Vec<String>> = vec![vec![]; deps.len()];
    for (chunk_i, chunk) in deps.chunks(500).enumerate() {
        let queries: Vec<Value> = chunk.iter().map(|d| json!({"package": {"name": d.name, "ecosystem": d.ecosystem}, "version": d.version})).collect();
        let resp: Value = c.post("https://api.osv.dev/v1/querybatch").json(&json!({ "queries": queries })).send()?.error_for_status()?.json()?;
        if let Some(results) = resp.get("results").and_then(|r| r.as_array()) {
            for (i, r) in results.iter().enumerate() {
                if let Some(v) = r.get("vulns").and_then(|v| v.as_array()) {
                    ids_per_dep[chunk_i * 500 + i] = v.iter().filter_map(|x| x.get("id").and_then(|i| i.as_str()).map(String::from)).collect();
                }
            }
        }
    }
    let dir = cache_dir();
    let _ = std::fs::create_dir_all(&dir);
    let mut details: HashMap<String, Value> = HashMap::new();
    for id in ids_per_dep.iter().flatten() {
        if details.contains_key(id) {
            continue;
        }
        let cp = dir.join(format!("{}.json", id.replace(['/', '\\', ':'], "_")));
        let fresh = std::fs::metadata(&cp).ok().and_then(|m| m.modified().ok()).map_or(false, |t| t.elapsed().map_or(false, |e| e.as_secs() < 86400));
        let v: Value = if fresh {
            serde_json::from_str(&std::fs::read_to_string(&cp).unwrap_or_default()).unwrap_or(Value::Null)
        } else {
            match c.get(format!("https://api.osv.dev/v1/vulns/{id}")).send().and_then(|r| r.error_for_status()).and_then(|r| r.json::<Value>()) {
                Ok(v) => {
                    let _ = std::fs::write(&cp, v.to_string());
                    v
                }
                Err(_) => Value::Null,
            }
        };
        details.insert(id.clone(), v);
    }
    Ok(advisories(deps, &ids_per_dep, &details))
}

fn advisories(deps: &[Dep], ids_per_dep: &[Vec<String>], details: &HashMap<String, Value>) -> Vec<Vec<Advisory>> {
    let mut out = Vec::new();
    for (di, ids) in ids_per_dep.iter().enumerate() {
        let d = &deps[di];
        let mut advs: Vec<Advisory> = Vec::new();
        for id in ids {
            let v = details.get(id).cloned().unwrap_or(Value::Null);
            let aliases: Vec<String> = v.get("aliases").and_then(|a| a.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default();
            // skip duplicates of the same advisory under another id (GHSA vs PYSEC vs CVE)
            if advs.iter().any(|a| a.aliases.contains(id) || aliases.contains(&a.id)) {
                continue;
            }
            let summary = v.get("summary").and_then(|s| s.as_str()).or_else(|| v.get("details").and_then(|s| s.as_str())).unwrap_or("").chars().take(300).collect::<String>();
            let severity = v.get("database_specific").and_then(|d| d.get("severity")).and_then(|s| s.as_str()).map(|s| s.to_ascii_lowercase()).unwrap_or_else(|| cvss_severity(&v));
            let fixed = fixed_version(&v, &d.name, &d.version);
            let malicious = id.starts_with("MAL-") || aliases.iter().any(|a| a.starts_with("MAL-"));
            let (symbols, symbols_structured) = crate::supply::advisory_symbols(&v, &d.name);
            advs.push(Advisory { id: id.clone(), aliases, summary, severity, fixed, malicious, symbols, symbols_structured });
        }
        out.push(advs);
    }
    out
}

fn cvss_severity(v: &Value) -> String {
    // Without a CVSS calculator we only trust an explicit numeric score.
    if let Some(arr) = v.get("severity").and_then(|s| s.as_array()) {
        for s in arr {
            if let Some(score) = s.get("score").and_then(|x| x.as_str()).and_then(|x| x.parse::<f64>().ok()) {
                return if score >= 9.0 { "critical" } else if score >= 7.0 { "high" } else if score >= 4.0 { "medium" } else { "low" }.into();
            }
        }
    }
    "medium".into()
}

fn fixed_version(v: &Value, pkg: &str, version: &str) -> Option<String> {
    // the "fixed" event of the range that contains our version (introduced <= version < fixed)
    let aff = v.get("affected")?.as_array()?;
    let mut fallback = None;
    for a in aff {
        if !a.get("package").and_then(|p| p.get("name")).and_then(|n| n.as_str()).map_or(true, |n| n.eq_ignore_ascii_case(pkg)) {
            continue;
        }
        for r in a.get("ranges").and_then(|r| r.as_array()).into_iter().flatten() {
            let mut introduced: Option<String> = None;
            for e in r.get("events").and_then(|e| e.as_array()).into_iter().flatten() {
                if let Some(i) = e.get("introduced").and_then(|x| x.as_str()) {
                    introduced = Some(i.to_string());
                }
                if let Some(f) = e.get("fixed").and_then(|x| x.as_str()) {
                    let lo_ok = introduced.as_deref().map_or(true, |i| i == "0" || vcmp(i, version) != std::cmp::Ordering::Greater);
                    if lo_ok && vcmp(version, f) == std::cmp::Ordering::Less {
                        return Some(f.to_string());
                    }
                    // otherwise the highest fixed version newer than ours
                    if vcmp(version, f) == std::cmp::Ordering::Less && fallback.as_deref().map_or(true, |b: &str| vcmp(f, b) == std::cmp::Ordering::Greater) {
                        fallback = Some(f.to_string());
                    }
                }
            }
        }
    }
    fallback
}

/// Compare dotted versions numerically (1.2.10 > 1.2.9); non-numeric parts compare as text.
fn vcmp(a: &str, b: &str) -> std::cmp::Ordering {
    let pa: Vec<&str> = a.trim_start_matches('v').split(|c| c == '.' || c == '-' || c == '+').collect();
    let pb: Vec<&str> = b.trim_start_matches('v').split(|c| c == '.' || c == '-' || c == '+').collect();
    for i in 0..pa.len().max(pb.len()) {
        let (x, y) = (pa.get(i).copied().unwrap_or("0"), pb.get(i).copied().unwrap_or("0"));
        let o = match (x.parse::<u64>(), y.parse::<u64>()) {
            (Ok(m), Ok(n)) => m.cmp(&n),
            _ => x.cmp(y),
        };
        if o != std::cmp::Ordering::Equal {
            return o;
        }
    }
    std::cmp::Ordering::Equal
}

/// Module names a package is imported under.
pub fn import_names(eco: &str, name: &str) -> Vec<String> {
    match eco {
        "npm" => vec![name.to_string()],
        "PyPI" => {
            let n = name.to_ascii_lowercase().replace('-', "_");
            let known: &[(&str, &str)] = &[
                ("pyyaml", "yaml"), ("beautifulsoup4", "bs4"), ("pillow", "PIL"), ("python_dateutil", "dateutil"), ("scikit_learn", "sklearn"),
                ("opencv_python", "cv2"), ("psycopg2_binary", "psycopg2"), ("pyjwt", "jwt"), ("protobuf", "google.protobuf"), ("python_jose", "jose"),
                ("pycryptodome", "Crypto"), ("pycrypto", "Crypto"), ("python_multipart", "multipart"), ("djangorestframework", "rest_framework"),
                ("msgpack_python", "msgpack"), ("gitpython", "git"), ("pymongo", "pymongo"), ("python_ldap", "ldap"), ("lxml", "lxml"), ("markupsafe", "markupsafe"),
            ];
            match known.iter().find(|(k, _)| *k == n) {
                Some((_, m)) => vec![m.to_string()],
                None => vec![n],
            }
        }
        _ => vec![],
    }
}

/// Is any of `mods` imported by first-party source text?
pub fn imported_by(eco: &str, mods: &[String], sources: &[(String, String)]) -> Vec<String> {
    let mut out = Vec::new();
    for (path, text) in sources {
        let hit = mods.iter().any(|m| match eco {
            "npm" => {
                let q = |p: &str| format!("'{m}{p}") ;
                let dq = |p: &str| format!("\"{m}{p}");
                ["'", "/"].iter().any(|p| text.contains(&q(p))) || ["\"", "/"].iter().any(|p| text.contains(&dq(p))) || text.contains(&format!("`{m}`"))
            }
            "PyPI" => text.lines().any(|l| {
                let l = l.trim_start();
                l.starts_with(&format!("import {m}")) || l.starts_with(&format!("from {m} ")) || l.starts_with(&format!("from {m}.")) || l.contains(&format!("import {m},")) || l.contains(&format!(", {m}"))&& l.starts_with("import ")
            }),
            _ => false,
        });
        if hit {
            out.push(path.clone());
        }
    }
    out
}

#[cfg(test)]
mod nuget_tests {
    use super::*;

    #[test]
    fn reads_csproj_props_config_and_lock() {
        let csproj = r#"<Project Sdk="Microsoft.NET.Sdk"><ItemGroup>
    <PackageReference Include="Newtonsoft.Json" Version="12.0.1" />
    <PackageReference Include="Serilog">
      <Version>2.10.0</Version>
    </PackageReference>
    <PackageReference Include="Floating" Version="1.*" />
    <PackageReference Include="FromProps" />
  </ItemGroup></Project>"#;
        let d = nuget_manifest(csproj, "Api.csproj");
        let got: Vec<(String, String)> = d.iter().map(|d| (d.name.clone(), d.version.clone())).collect();
        assert!(got.contains(&("Newtonsoft.Json".into(), "12.0.1".into())), "{got:?}");
        assert!(got.contains(&("Serilog".into(), "2.10.0".into())), "{got:?}");
        assert_eq!(got.len(), 2, "{got:?}");
        assert!(d.iter().all(|d| d.ecosystem == "NuGet" && d.direct));
        let cfg = r#"<packages><package id="jQuery" version="3.3.1" targetFramework="net48" /></packages>"#;
        assert_eq!(nuget_manifest(cfg, "packages.config")[0].name, "jQuery");
        let lock = r#"{"version":1,"dependencies":{"net8.0":{"Newtonsoft.Json":{"type":"Direct","requested":"[12.0.1, )","resolved":"12.0.1"},"System.Text.Encodings.Web":{"type":"Transitive","resolved":"4.5.0"},"MyLib":{"type":"Project"}}}}"#;
        let l = nuget_lock(lock, "packages.lock.json");
        assert_eq!(l.len(), 2);
        assert!(l.iter().any(|d| d.name == "Newtonsoft.Json" && d.direct));
        assert!(l.iter().any(|d| d.name == "System.Text.Encodings.Web" && !d.direct));
        assert!(is_nuget_manifest("Web.fsproj") && is_nuget_manifest("Directory.Packages.props") && !is_nuget_manifest("package.json"));
    }
}
