use clap::{Args, Parser, Subcommand};
use std::io::{IsTerminal, Read};
use std::path::PathBuf;
use wrkr_security::{bench, config, model::*, report, v1, Options};

#[derive(Parser)]
#[command(name = "wrkr-security", version, about = "the wrkr security: real, exploitable issues in your repo or PR — no key needed", args_conflicts_with_subcommands = true)]
struct Cli {
    #[command(subcommand)]
    cmd: Option<Cmd>,
    #[command(flatten)]
    scan: ScanArgs,
}

#[derive(Subcommand)]
enum Cmd {
    /// Scan a repository (default command)
    Scan(ScanArgs),
    /// Score against the OWASP Benchmark (Java) using its expected results
    Bench(BenchArgs),
    /// List the rules
    Rules,
    /// Export a software bill of materials: every dependency with version, purl and licence
    Sbom {
        /// Repository root (default: current directory)
        path: Option<PathBuf>,
        /// cyclonedx (CycloneDX 1.5 JSON) or spdx (SPDX 2.3 JSON)
        #[arg(long, short = 'f', default_value = "cyclonedx")]
        format: String,
        #[arg(long, short = 'o')]
        output: Option<PathBuf>,
        /// No network: licences only from lockfiles and installed packages (no deps.dev lookup)
        #[arg(long)]
        offline: bool,
    },
    /// Render an existing JSON report (either schema) as text | sarif | markdown | comments | json | native
    Render {
        report: PathBuf,
        #[arg(long, short = 'f', default_value = "text")]
        format: String,
        #[arg(long, short = 'o')]
        output: Option<PathBuf>,
    },
}

#[derive(Args, Clone)]
struct ScanArgs {
    /// Repository root (default: current directory)
    path: Option<PathBuf>,
    /// Repository root, as a flag (same as the positional path)
    #[arg(long = "path", value_name = "DIR")]
    path_flag: Option<PathBuf>,
    /// Report only what changed since this git ref (committed and uncommitted), e.g. origin/main
    #[arg(long)]
    base: Option<String>,
    /// Report only what a unified diff adds or touches: `-` reads it from stdin, or a diff file.
    /// (A git ref here still works, like --base.)
    #[arg(long)]
    diff: Option<String>,
    /// Report only what this pull request changes (number or URL; gh or GITHUB_TOKEN). Run in a checkout of its head.
    #[arg(long)]
    pr: Option<String>,
    /// Print the report as JSON (schema wrkr.report/v1)
    #[arg(long)]
    json: bool,
    /// Output format: text | json | sarif | markdown | comments | native (the engine's own wrkr.security/v1 JSON)
    #[arg(long, short = 'f')]
    format: Option<String>,
    /// Also write SARIF 2.1.0 to this file
    #[arg(long)]
    sarif: Option<PathBuf>,
    /// Write the main output to this file instead of stdout
    #[arg(long, short = 'o')]
    output: Option<PathBuf>,
    /// Skip network calls (no OSV dependency lookup)
    #[arg(long)]
    offline: bool,
    #[arg(long)]
    no_deps: bool,
    #[arg(long)]
    no_secrets: bool,
    #[arg(long)]
    no_code: bool,
    /// Also scan test files
    #[arg(long)]
    include_tests: bool,
    #[arg(long)]
    min_severity: Option<String>,
    /// Exit with code 1 when a finding at/above this severity is present
    #[arg(long)]
    fail_on: Option<String>,
    /// Suppress findings already present in this earlier JSON report
    #[arg(long)]
    baseline: Option<PathBuf>,
    /// Comma-separated relative file list to restrict the scan to
    #[arg(long)]
    files: Option<String>,
    /// List unreachable dependency advisories in text output
    #[arg(long)]
    show_unreachable: bool,
}

#[derive(Args)]
struct BenchArgs {
    /// Path to a BenchmarkJava checkout
    #[arg(long)]
    benchmark: PathBuf,
    /// Score an existing wrkr JSON report instead of scanning
    #[arg(long)]
    report: Option<PathBuf>,
    /// Extra SARIF results to score side by side: name=path.sarif
    #[arg(long)]
    other: Vec<String>,
    /// Write the wrkr JSON report produced by the scan here
    #[arg(long)]
    save: Option<PathBuf>,
    #[arg(long)]
    json: bool,
}

fn main() {
    let cli = Cli::parse();
    let code = match cli.cmd {
        Some(Cmd::Rules) => {
            for r in wrkr_security::rules::RULES {
                println!("{:24} CWE-{:<5} {:9} {}", r.id, r.cwe, r.severity.as_str(), r.title);
            }
            0
        }
        Some(Cmd::Bench(b)) => run_bench(b),
        Some(Cmd::Sbom { path, format, output, offline }) => run_sbom(path.unwrap_or_else(|| PathBuf::from(".")), &format, output, offline),
        Some(Cmd::Render { report, format, output }) => {
            let rep: Report = match std::fs::read_to_string(&report).map_err(anyhow::Error::from).and_then(|t| v1::parse(&t)) {
                Ok(r) => r,
                Err(e) => {
                    eprintln!("wrkr-security: cannot read report {}: {e}", report.display());
                    std::process::exit(2);
                }
            };
            let out = render(&rep, &format, output.is_none(), false);
            match output {
                Some(p) => std::fs::write(p, out).map(|_| 0).unwrap_or(2),
                None => {
                    print!("{out}");
                    0
                }
            }
        }
        Some(Cmd::Scan(s)) => run_scan(s),
        None => run_scan(cli.scan),
    };
    std::process::exit(code);
}

fn run_scan(a: ScanArgs) -> i32 {
    let root = a.path_flag.clone().or_else(|| a.path.clone()).unwrap_or_else(|| PathBuf::from("."));
    if !root.is_dir() {
        eprintln!("wrkr-security: no such folder: {}", root.display());
        return 2;
    }
    let cfg = match config::load(&root) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("wrkr-security: {e}");
            return 2;
        }
    };
    let mut o = Options::new(root.clone());
    let mut target = Target { head: git_head(&root), ..Default::default() };
    match pick_diff(&a, &root) {
        Ok(Picked::Base(b)) => {
            target.base = Some(b.clone());
            o.diff_base = Some(b);
        }
        Ok(Picked::Text(t, label)) => {
            o.diff_text = Some(t);
            o.diff_label = Some(label);
        }
        Ok(Picked::Pr(t, n, repo)) => {
            o.diff_text = Some(t);
            o.diff_label = Some(format!("pr:{n}"));
            target.pr = Some(n.to_string());
            target.repo = repo;
        }
        Ok(Picked::Whole) => {}
        Err(e) => {
            eprintln!("wrkr-security: {e:#}");
            return 2;
        }
    }
    o.offline = a.offline;
    o.deps = !a.no_deps && cfg.dependencies.unwrap_or(true);
    o.secrets = !a.no_secrets && cfg.secrets.unwrap_or(true);
    o.code = !a.no_code;
    o.include_tests = a.include_tests || cfg.include_tests.unwrap_or(false);
    o.baseline = a.baseline.clone();
    o.ignore = cfg.ignore.clone();
    o.disable_rules = cfg.disable_rules.clone();
    o.license_policy = wrkr_security::supply::LicensePolicy { deny: cfg.license_deny.clone(), warn: cfg.license_warn.clone(), include_dev: cfg.license_include_dev.unwrap_or(false) };
    if let Some(s) = a.min_severity.as_deref().or(cfg.min_severity.as_deref()).and_then(Severity::parse) {
        o.min_severity = s;
    }
    if let Some(f) = &a.files {
        o.only_files = f.split(',').map(|s| s.trim().replace('\\', "/")).filter(|s| !s.is_empty()).collect();
    }
    let mut rep = match wrkr_security::scan(&o) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("wrkr-security: {e:#}");
            return 2;
        }
    };
    if target.base.is_none() {
        target.base = a.base.clone();
    }
    rep.target = Some(target);
    let fmt = if a.json { "json".to_string() } else { a.format.clone().unwrap_or_else(|| "text".into()) };
    let out = render(&rep, &fmt, a.output.is_none(), a.show_unreachable);
    match &a.output {
        Some(p) => {
            if let Err(e) = std::fs::write(p, &out) {
                eprintln!("wrkr-security: cannot write {}: {e}", p.display());
                return 2;
            }
        }
        None => print!("{out}"),
    }
    if let Some(p) = &a.sarif {
        if let Err(e) = std::fs::write(p, serde_json::to_string_pretty(&report::sarif(&rep)).unwrap()) {
            eprintln!("wrkr-security: cannot write {}: {e}", p.display());
            return 2;
        }
    }
    if let Some(th) = a.fail_on.as_deref().or(cfg.fail_on.as_deref()).and_then(Severity::parse) {
        if rep.findings.iter().any(|f| f.severity >= th) {
            return 1;
        }
    }
    0
}

fn run_sbom(root: PathBuf, format: &str, output: Option<PathBuf>, offline: bool) -> i32 {
    use wrkr_security::{deps, supply};
    if !root.is_dir() {
        eprintln!("wrkr-security: no such folder: {}", root.display());
        return 2;
    }
    let root = root.canonicalize().unwrap_or(root);
    let cfg = match config::load(&root) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("wrkr-security: {e}");
            return 2;
        }
    };
    let mut files = wrkr_security::list_files(&root);
    if let Some(n) = wrkr_security::new_files(&root) {
        eprintln!("wrkr-security: {n}");
    }
    files.retain(|p| {
        let r = p.strip_prefix(&root).unwrap_or(p).to_string_lossy().replace('\\', "/");
        !cfg.ignore.iter().any(|i| r.starts_with(i.trim_start_matches("./")) || wrkr_security::glob_match(i, &r))
    });
    let list = deps::collect(&root, &files);
    let lic = supply::licenses(&root, &files, &list, offline);
    let created = v1::now_rfc3339();
    let doc = match format {
        "cyclonedx" | "cdx" => supply::cyclonedx(&root, &list, &lic, &created),
        "spdx" => supply::spdx(&root, &list, &lic, &created),
        other => {
            eprintln!("wrkr-security: unknown SBOM format {other:?} (use cyclonedx or spdx)");
            return 2;
        }
    };
    let text = serde_json::to_string_pretty(&doc).unwrap() + "\n";
    match output {
        Some(p) => {
            if let Err(e) = std::fs::write(&p, text) {
                eprintln!("wrkr-security: cannot write {}: {e}", p.display());
                return 2;
            }
            eprintln!("SBOM: {} packages, {} with a known licence -> {}", list.len(), lic.iter().filter(|l| l.is_some()).count(), p.display());
        }
        None => print!("{text}"),
    }
    0
}

fn run_bench(b: BenchArgs) -> i32 {
    // OWASP Benchmark Java (expectedresults-1.2.csv, src/main) or Python (expectedresults-0.1.csv, repo root)
    let csv = std::fs::read_dir(&b.benchmark)
        .ok()
        .and_then(|d| d.flatten().map(|e| e.path()).filter(|p| p.file_name().and_then(|n| n.to_str()).map_or(false, |n| n.starts_with("expectedresults-") && n.ends_with(".csv"))).max());
    let Some(csv) = csv else {
        eprintln!("no expectedresults-*.csv in {}", b.benchmark.display());
        return 2;
    };
    let exp = match bench::load_expected(&csv) {
        Ok(e) => e,
        Err(e) => {
            eprintln!("cannot read {}: {e}", csv.display());
            return 2;
        }
    };
    let rep: Report = match &b.report {
        Some(p) => v1::parse(&std::fs::read_to_string(p).unwrap_or_default()).expect("report json"),
        None => {
            let main = b.benchmark.join("src").join("main");
            let mut o = Options::new(if main.is_dir() { main } else { b.benchmark.clone() });
            o.deps = false;
            o.secrets = false;
            wrkr_security::scan(&o).expect("scan")
        }
    };
    if let Some(s) = &b.save {
        std::fs::write(s, serde_json::to_string_pretty(&rep).unwrap()).unwrap();
    }
    let det: Vec<(String, u32)> = rep
        .findings
        .iter()
        .filter(|f| f.ai.as_ref().and_then(|a| a.get("verdict")).and_then(|v| v.as_str()) != Some("false_positive"))
        .filter_map(|f| f.cwe.map(|c| (f.file.clone(), c)))
        .collect();
    let mut scores = vec![bench::score("wrkr", &exp, &det)];
    for o in &b.other {
        let Some((name, path)) = o.split_once('=') else { continue };
        let v: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap_or_default()).unwrap_or_default();
        scores.push(bench::score(name, &exp, &bench::sarif_detections(&v)));
    }
    if b.json {
        println!("{}", serde_json::to_string_pretty(&scores).unwrap());
    } else {
        let which = csv.file_name().and_then(|n| n.to_str()).unwrap_or("");
        println!("OWASP Benchmark, {} ({} test cases), scan {} ms\n", which, scores[0].cases, rep.stats.elapsed_ms);
        println!("{}", bench::table(&scores));
    }
    0
}

enum Picked {
    Whole,
    Base(String),
    Text(String, String),
    Pr(String, u64, Option<String>),
}

/// Which change to report on: --pr, --diff - (stdin), --diff <file>, --base / --diff <ref>, or the whole repo.
fn pick_diff(a: &ScanArgs, root: &std::path::Path) -> anyhow::Result<Picked> {
    if let Some(p) = &a.pr {
        let (text, r) = wrkr_security::pr::diff(root, p)?;
        let repo = r.repo.or_else(|| wrkr_security::pr::repo_of(root));
        return Ok(Picked::Pr(text, r.number, repo));
    }
    match a.diff.as_deref() {
        Some("-") => {
            let mut s = String::new();
            std::io::stdin().read_to_string(&mut s)?;
            if !s.trim().is_empty() && !s.contains("@@") {
                anyhow::bail!("--diff -: stdin is not a unified diff (no @@ hunk headers)");
            }
            Ok(Picked::Text(s, "stdin".into()))
        }
        Some(d) if std::path::Path::new(d).is_file() => Ok(Picked::Text(std::fs::read_to_string(d)?, "file".into())),
        Some(d) => Ok(Picked::Base(d.to_string())),
        None => Ok(a.base.clone().map(Picked::Base).unwrap_or(Picked::Whole)),
    }
}

fn git_head(root: &std::path::Path) -> Option<String> {
    let out = std::process::Command::new("git").arg("-C").arg(root).args(["rev-parse", "HEAD"]).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

fn render(rep: &Report, fmt: &str, tty: bool, show_unreachable: bool) -> String {
    match fmt {
        "json" | "v1" => serde_json::to_string_pretty(&v1::report(rep, &v1::now_rfc3339())).unwrap(),
        "native" | "engine" => serde_json::to_string_pretty(rep).unwrap(),
        "sarif" => serde_json::to_string_pretty(&report::sarif(rep)).unwrap(),
        "markdown" | "md" => report::markdown(rep),
        "comments" => {
            let v: Vec<serde_json::Value> = rep.findings.iter().map(|f| serde_json::json!({"id": f.id, "path": f.file, "line": f.line, "severity": f.severity, "body": report::comment(f)})).collect();
            serde_json::to_string_pretty(&v).unwrap()
        }
        _ => {
            let color = tty && std::io::stdout().is_terminal() && std::env::var_os("NO_COLOR").is_none();
            let mut t = report::text(rep, color);
            if show_unreachable {
                for f in &rep.unreachable {
                    t.push_str(&format!("  [unreachable] {} — {}
", f.title, f.message));
                }
            }
            t
        }
    }
}
