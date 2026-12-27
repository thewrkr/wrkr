//! A project can bring a link to a file of the person who scans it. Such a file is not scanned. And a pull request can
//! bring its own settings: those do not count in CI.

use std::path::{Path, PathBuf};
use std::process::Command;
use wrkr_security::{list_files, new_files};

fn git(dir: &Path, args: &[&str]) {
    assert!(Command::new("git").arg("-C").arg(dir).args(args).status().expect("git").success());
}

/// A link to a folder: a junction on Windows, which needs no rights.
fn link(to: &Path, at: &Path) {
    #[cfg(unix)]
    std::os::unix::fs::symlink(to, at).expect("link");
    #[cfg(windows)]
    assert!(Command::new("cmd").args(["/c", "mklink", "/J"]).arg(at).arg(to).output().expect("mklink").status.success());
}

#[test]
fn a_link_does_not_lead_out_of_the_project() {
    let top = std::env::temp_dir().join(format!("wrkr-links-{}", std::process::id()));
    let root = top.join("project");
    for d in ["home", "project/inner", "project/outer", "project/mine", "project/src", "project/kept", "project/fresh", "project/loose"] {
        std::fs::create_dir_all(top.join(d)).unwrap();
    }
    for f in ["home/x.js", "project/inner/x.js", "project/outer/x.js", "project/mine/x.js", "project/src/x.js", "project/kept/x.js", "project/fresh/x.js"] {
        std::fs::write(top.join(f), "1").unwrap();
    }
    std::fs::write(root.join(".gitignore"), "kept/\n").unwrap();
    git(&root, &["init", "-q"]);
    git(&root, &["add", "-A"]);
    std::fs::write(root.join("loose/x.js"), "1").unwrap(); // git does not have it yet
    // git has these four as files; on disk the folders are links now
    for (at, to) in [("inner", root.join("src")), ("outer", top.join("home")), ("mine", root.join("kept")), ("fresh", root.join("loose"))] {
        std::fs::remove_dir_all(root.join(at)).unwrap();
        link(&to, &root.join(at));
    }
    let root = root.canonicalize().unwrap();
    let mut got: Vec<String> = list_files(&root)
        .iter()
        .map(|p: &PathBuf| p.strip_prefix(&root).unwrap().to_string_lossy().replace('\\', "/"))
        .filter(|p| p.ends_with("x.js"))
        .collect();
    got.sort();
    for at in ["inner", "outer", "mine", "fresh"] {
        // the link itself, so that nothing is deleted behind it
        std::fs::remove_dir(root.join(at)).or_else(|_| std::fs::remove_file(root.join(at))).unwrap();
    }
    std::fs::remove_dir_all(&top).unwrap();
    assert_eq!(got, ["inner/x.js", "src/x.js"]);
}

/// Git still says .ENV after a rename to .env on a disk where both are one file: it is scanned. Where they are two, a link
/// .ENV that git has says nothing about the .env it leads to, which git ignores.
#[test]
fn a_link_with_the_name_of_an_ignored_file_does_not_stand_for_it() {
    let root = std::env::temp_dir().join(format!("wrkr-case-{}", std::process::id()));
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::write(root.join("src/a.js"), "1").unwrap();
    git(&root, &["init", "-q"]);
    git(&root, &["add", "-A"]);
    std::fs::rename(root.join("src"), root.join("moved")).unwrap();
    std::fs::rename(root.join("moved"), root.join("SRC")).unwrap();
    link(&root.join("SRC"), &root.join("by-link"));
    std::fs::write(root.join(".env"), "1").unwrap();
    std::fs::write(root.join(".gitignore"), ".env\n").unwrap();
    let names = |root: &Path| -> Vec<String> { list_files(root).iter().map(|p| p.strip_prefix(root).unwrap().to_string_lossy().replace('\\', "/")).collect() };
    let one_disk = root.join("src").exists();
    if !one_disk {
        #[cfg(unix)]
        std::os::unix::fs::symlink(".env", root.join(".ENV")).unwrap();
        git(&root, &["add", "-A"]); // two names here: git does not have SRC until then
    }
    let got = names(&root);
    std::fs::remove_dir(root.join("by-link")).or_else(|_| std::fs::remove_file(root.join("by-link"))).unwrap();
    std::fs::remove_dir_all(&root).unwrap();
    if one_disk {
        assert!(got.contains(&"src/a.js".to_string()), "{got:?}");
    } else {
        assert!(got.contains(&"SRC/a.js".to_string()) && !got.iter().any(|p| p.eq_ignore_ascii_case(".env")), "{got:?}");
    }
}

/// What git ignores the project's own .gitignore says. When a pull request takes the .env out of there, it is a new file.
#[test]
fn a_file_git_does_not_have_is_not_scanned_and_that_is_said() {
    let root = std::env::temp_dir().join(format!("wrkr-new-{}", std::process::id()));
    std::fs::create_dir_all(root.join("ignored")).unwrap();
    let names = |dir: &Path| -> Vec<String> { list_files(dir).iter().map(|p| p.file_name().unwrap().to_string_lossy().to_string()).collect() };
    std::fs::write(root.join(".gitignore"), "ignored/\n").unwrap();
    std::fs::write(root.join("ignored/b.js"), "1").unwrap();
    git(&root, &["init", "-q"]);
    let nothing_added = (names(&root), new_files(&root));
    std::fs::write(root.join("a.js"), "1").unwrap();
    git(&root, &["add", "-A"]);
    let all_added = (names(&root), new_files(&root));
    std::fs::write(root.join(".env"), "TOKEN = 'a-long-enough-secret-value'\n").unwrap();
    let one_new = (names(&root), new_files(&root));
    let ignored = names(&root.join("ignored")); // somebody chose a folder git ignores as a whole
    let r = Command::new(env!("CARGO_BIN_EXE_wrkr-security")).arg("scan").arg(&root).args(["--json", "--offline"]).output().unwrap();
    std::fs::remove_dir_all(&root).unwrap();
    let said = Some("1 new file is not looked at: git add it first (git status shows which).".to_string());
    assert_eq!(nothing_added, (vec![], said.clone()));
    assert_eq!(all_added, (vec![".gitignore".to_string(), "a.js".to_string()], None));
    assert_eq!(one_new, (all_added.0, said.clone()));
    assert_eq!(ignored, ["b.js"]);
    let out = String::from_utf8_lossy(&r.stdout);
    assert!(out.contains(&said.unwrap()) && !out.contains(".env"), "{out}");
}

#[test]
fn in_ci_the_settings_are_those_of_the_base_branch() {
    let root = std::env::temp_dir().join(format!("wrkr-ref-{}", std::process::id()));
    std::fs::create_dir_all(&root).unwrap();
    std::fs::write(root.join("a.js"), "const cp = require('child_process');\nmodule.exports = (req, res) => cp.exec('ls ' + req.query.d);\n").unwrap();
    git(&root, &["init", "-q"]);
    git(&root, &["add", "-A"]);
    git(&root, &["-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "-m", "base"]);
    std::fs::write(root.join(".wrkr.yml"), "security:\n  ignore: [a.js]\n").unwrap();
    let scan = |at: &str| {
        let r = Command::new(env!("CARGO_BIN_EXE_wrkr-security")).arg("scan").arg(&root).args(["--json", "--offline"]).env("WRKR_CONFIG_REF", at).output().unwrap();
        (r.status.code(), String::from_utf8_lossy(&r.stdout).contains("\"a.js\""), String::from_utf8_lossy(&r.stderr).to_string())
    };
    let (own, base, gone) = (scan(""), scan("HEAD"), scan("not-here"));
    std::fs::remove_dir_all(&root).unwrap();
    assert!(!own.1, "{own:?}");
    assert!(base.1, "{base:?}");
    assert!(gone.0 == Some(2) && gone.2.contains("not here"), "{gone:?}");
}
