"""Build and audit public Apple Shortcuts from an exact Git commit on macOS."""

import argparse
import hashlib
import json
import plistlib
import re
import subprocess
import sys
import tempfile
from pathlib import Path

VARIANTS = {
    "Apple-Health-Sync.shortcut": ([], ["base"]),
    "Apple-Health-Sync-Sleep.shortcut": (["--with-sleep"], ["all"]),
    "Apple-Health-Sync-Watch.shortcut": (
        ["--watch"], ["base", "active_kcal", "exercise_min", "rhr", "hrv", "stand", "sleep", "weight_kg"]
    ),
}
PLACEHOLDERS = ("https://YOUR-WORKER.example/ingest", "Paste your API token")
URL_GUARD = (
    r"\Ahttps://(?!(?i:YOUR-WORKER\.example)(?=[:/]))"
    r"[A-Za-z0-9](?:[A-Za-z0-9.\-]*[A-Za-z0-9])?(?::[0-9]{1,5})?/ingest\z"
)
SIGNER_METADATA = {
    "WFQuickActionSurfaces": [],
    "WFWorkflowHasOutputFallback": False,
    "WFWorkflowHasShortcutInputVariables": False,
    "WFWorkflowInputContentItemClasses": [],
    "WFWorkflowOutputContentItemClasses": [],
    "WFWorkflowMinimumClientVersionString": "900",
    "WFWorkflowClientVersion": "5114.0.6.204",
}
ROOT_SHA256 = "63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179"
INTERMEDIATE_SHA256 = "7da79ba48b1c160852433c15a684dfe4747b81d1720787c339609cab7c68326c"
LEAF_EXTENSIONS = {
    "X509v3 Basic Constraints", "X509v3 Authority Key Identifier", "X509v3 Subject Key Identifier",
    "X509v3 Certificate Policies", "X509v3 Key Usage", "1.2.840.113635.100.18.1",
}
EMAIL = re.compile(rb"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")
REPO = Path(__file__).resolve().parent.parent


class AuditError(Exception):
    pass


def require(condition, reason):
    if not condition:
        raise AuditError(reason)


def run(*args, data=None, cwd=None):
    result = subprocess.run(args, input=data, capture_output=True, cwd=cwd, timeout=180)
    require(result.returncode == 0, f"{Path(args[0]).name} failed (exit {result.returncode})")
    return result.stdout


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def version(commit, repo):
    require(re.fullmatch(r"[a-f0-9]{40}", commit), "supply an exact 40-character Git commit")
    resolved = run("git", "rev-parse", "--verify", f"{commit}^{{commit}}", cwd=repo).decode().strip()
    require(resolved == commit, "the object must be the exact commit")


def workflow_strings(value):
    if isinstance(value, dict):
        for key, item in value.items():
            yield key
            yield from workflow_strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from workflow_strings(item)
    elif isinstance(value, str):
        yield value
    else:
        require(not isinstance(value, bytes), "workflow contains an unreviewed binary field")


def audit_generic(workflow, segments):
    questions = workflow["WFWorkflowImportQuestions"]
    actions = workflow["WFWorkflowActions"]
    require(len(questions) == 2, "expected two import questions")
    for index, (question, placeholder) in enumerate(zip(questions, PLACEHOLDERS, strict=True)):
        require(question["ActionIndex"] == index and question["ParameterKey"] == "WFTextActionText"
                and question["DefaultValue"] == placeholder, "unexpected import question")
        action = actions[index]
        require(action["WFWorkflowActionIdentifier"] == "is.workflow.actions.gettext"
                and action["WFWorkflowActionParameters"]["WFTextActionText"]["Value"]["string"] == placeholder,
                "unexpected initial Text action")

    seen_segments = []
    for action in actions:
        if action["WFWorkflowActionIdentifier"] != "is.workflow.actions.downloadurl":
            continue
        params = action["WFWorkflowActionParameters"]
        headers = params["WFHTTPHeaders"]["Value"]["WFDictionaryFieldValueItems"]
        by_name = {field["WFKey"]["Value"]["string"]: field["WFValue"]["Value"] for field in headers}
        auth = by_name["Authorization"]
        require(params["WFHTTPMethod"] == "POST" and
                auth["string"] == "Bearer \ufffc" and len(auth["attachmentsByRange"]) == 1,
                "unexpected request method or literal credential")
        seen_segments.append(by_name["X-Sync-Segment"]["string"])
    require(seen_segments == segments, "unexpected upload segments or order")

    for value in workflow_strings({key: value for key, value in workflow.items() if key not in SIGNER_METADATA}):
        require(not EMAIL.search(value.encode()), "workflow contains an email-like value")
        require(not re.search(r"(?i)(?:https?://|(?:\d{1,3}\.){3}\d{1,3})", value)
                or value in (PLACEHOLDERS[0], URL_GUARD), "workflow contains an unexpected URL or IP")
        require(not re.search(r"(?i)\bBearer +[A-Za-z0-9._~+/=\-]{32,}", value),
                "workflow contains a literal bearer credential")


def compare_workflows(workflow, expected):
    normalized = dict(workflow)
    for key, signer_value in SIGNER_METADATA.items():
        if key not in normalized:
            continue
        if key in expected and plistlib.dumps(expected[key]) == plistlib.dumps(normalized[key]):
            continue
        require(plistlib.dumps(normalized[key]) == plistlib.dumps(signer_value),
                "unreviewed value in signing metadata")
        if key in expected:
            normalized[key] = expected[key]
        else:
            del normalized[key]
    require(plistlib.dumps(normalized) == plistlib.dumps(expected), "workflow differs from the exact generator output")


def certificate_info(signed, scratch):
    raw = signed.read_bytes()
    require(raw[:8] == b"AEA1\0\0\0\0" and len(raw) >= 12, "unexpected AEA profile")
    require(not EMAIL.search(raw), "signed file contains an email-like value")
    auth_size = int.from_bytes(raw[8:12], "little")
    require(0 < auth_size <= min(16384, len(raw) - 12), "invalid AEA auth block length")
    auth = plistlib.loads(raw[12:12 + auth_size])
    require(set(auth) == {"SigningCertificateChain"}, "unexpected AEA auth keys")
    chain = auth["SigningCertificateChain"]
    require(isinstance(chain, list) and len(chain) == 3 and all(isinstance(cert, bytes) for cert in chain),
            "expected a three-certificate chain")
    leaf, intermediate, root = chain
    require(sha256(root) == ROOT_SHA256 and sha256(intermediate) == INTERMEDIATE_SHA256,
            "unreviewed Apple root or intermediate")

    for name, cert in zip(("leaf", "intermediate", "root"), chain, strict=True):
        pem = run("/usr/bin/openssl", "x509", "-inform", "DER", "-outform", "PEM", data=cert)
        (scratch / f"{name}.pem").write_bytes(pem)
    run("/usr/bin/openssl", "verify", "-check_ss_sig", "-CAfile", scratch / "root.pem",
        "-untrusted", scratch / "intermediate.pem", scratch / "leaf.pem")

    summary = run("/usr/bin/openssl", "x509", "-inform", "DER", "-noout", "-subject", "-serial",
                  "-nameopt", "RFC2253", data=leaf).decode()
    subject, serial = summary.splitlines()
    attributes = subject.removeprefix("subject=").strip().split(",")
    common_names = [value[3:] for value in attributes if value.startswith("CN=")]
    require(len(attributes) == 3 and "O=Apple Inc." in attributes and "C=US" in attributes
            and len(common_names) == 1 and re.fullmatch(r"[0-9a-fA-F]{32}", common_names[0])
            and re.fullmatch(r"serial=[0-9a-fA-F]+", serial), "unexpected leaf subject or serial")
    details = run("/usr/bin/openssl", "x509", "-inform", "DER", "-noout", "-text", data=leaf).decode()
    extensions = re.findall(r"^ {12}((?:X509v3 [^:\n]+|[0-9]+(?:\.[0-9]+)+)):", details, re.M)
    require(len(extensions) == len(LEAF_EXTENSIONS) and set(extensions) == LEAF_EXTENSIONS,
            "unreviewed leaf extensions")
    asn1 = run("/usr/bin/openssl", "asn1parse", "-inform", "DER", data=leaf).decode()
    require(re.search(r"OBJECT +:1\.2\.840\.113635\.100\.18\.1\n[^\n]*OCTET STRING +\[HEX DUMP\]:0500\n", asn1),
            "unexpected leaf marker")

    public_key = run("/usr/bin/openssl", "x509", "-inform", "DER", "-noout", "-pubkey", data=leaf)
    spki = run("/usr/bin/openssl", "pkey", "-pubin", "-outform", "DER", data=public_key)
    p256_prefix = bytes.fromhex("3059301306072a8648ce3d020106082a8648ce3d030107034200")
    require(spki.startswith(p256_prefix) and len(spki) == len(p256_prefix) + 65 and spki[-65] == 4,
            "unexpected leaf key format")
    return common_names[0].lower(), int(serial.removeprefix("serial="), 16), spki[-65:]


def audit_signed(signed, expected, segments, scratch):
    cn, serial, key = certificate_info(signed, scratch)
    archive = scratch / "shortcut.aar"
    run("/usr/bin/aea", "decrypt", "-i", signed, "-o", archive, "-sign-pub-value", "hex:" + key.hex())
    entries = json.loads(run("/usr/bin/aa", "list", "-i", archive, "-list-format", "json"))
    require([(entry["TYP"], entry["PAT"]) for entry in entries] == [("D", ""), ("F", "Shortcut.wflow")],
            "unexpected Apple Archive members")
    require(set(entries[0]) <= {"TYP", "PAT", "MOD", "MTM"}
            and set(entries[1]) <= {"TYP", "PAT", "MOD", "MTM", "DAT"}, "unexpected archive metadata")
    extracted = scratch / "workflow"
    extracted.mkdir()
    run("/usr/bin/aa", "extract", "-i", archive, "-d", extracted)
    workflow = plistlib.loads((extracted / "Shortcut.wflow").read_bytes())
    compare_workflows(workflow, expected)
    audit_generic(workflow, segments)
    return cn, serial, key


def package(commit, output, prepare, manifest, repo=REPO):
    version(commit, repo)
    output = output.resolve()
    repo_root = Path(run("git", "rev-parse", "--show-toplevel", cwd=repo).decode().strip()).resolve()
    require(not output.is_relative_to(repo_root), "store signed containers outside the checkout")
    checksums = output / "SHA256SUMS.txt"
    provenance = output / "provenance.json"
    if prepare:
        output.mkdir(mode=0o700)
    require(output.is_dir(), "asset directory does not exist")
    if manifest:
        require(not checksums.exists() and not provenance.exists(), "manifest files already exist")

    identities = []
    sums = []
    artifacts = {}
    with tempfile.TemporaryDirectory(prefix="shortcut-audit-") as tmp:
        scratch = Path(tmp)
        builder = scratch / "build_shortcut.py"
        builder.write_bytes(run("git", "show", f"{commit}:shortcut/build_shortcut.py", cwd=repo))
        for name, (flags, segments) in VARIANTS.items():
            work = scratch / Path(name).stem
            work.mkdir()
            unsigned = (output if prepare else work) / f"{Path(name).stem}-unsigned.shortcut"
            run(sys.executable, "-I", builder, *flags, "--output", unsigned)
            run("/usr/bin/plutil", "-lint", unsigned)
            expected = plistlib.loads(unsigned.read_bytes())
            audit_generic(expected, segments)
            if prepare:
                print(f"{unsigned.name}: generic XML workflow verified")
                continue
            signed = output / name
            identities.append(audit_signed(signed, expected, segments, work))
            sums.append(f"{sha256(signed.read_bytes())}  {name}\n")
            artifacts[name] = {"builder_flags": flags, "segments": segments, "actions": len(expected["WFWorkflowActions"])}
            print(f"{name}: AEA1, Apple chain, payload and import defaults verified ({len(segments)} segments)",
                  flush=True)

    if prepare:
        return
    for index in range(3):
        require(len({identity[index] for identity in identities}) == len(VARIANTS),
                "leaf CN, serial or public key repeated in this set")
    metadata = {"source_commit": commit, "builder": "python3 -I shortcut/build_shortcut.py",
                "signing_mode": "anyone", "audit": "passed", "assets": artifacts}
    digest_list = "".join(sums)
    provenance_json = json.dumps(metadata, indent=2) + "\n"
    if manifest:
        checksums.write_text(digest_list, encoding="utf-8")
        provenance.write_text(provenance_json, encoding="utf-8")
    else:
        require(checksums.read_text(encoding="utf-8") == digest_list, "SHA256SUMS.txt mismatch")
        require(json.loads(provenance.read_text(encoding="utf-8")) == metadata, "provenance.json mismatch")
    print("Three distinct leaf CNs, serials and public keys. Checksums and provenance verified.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("commit", help="exact candidate Git commit")
    parser.add_argument("output", type=Path, help="asset directory outside the checkout")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--prepare", action="store_true", help="generate unsigned workflows into a new directory")
    mode.add_argument("--manifest", action="store_true", help="write checksums and provenance after verifying signatures")
    args = parser.parse_args()
    try:
        package(args.commit, args.output, args.prepare, args.manifest)
    except AuditError as error:
        parser.exit(1, f"Shortcut audit failed: {error}\n")
    except (OSError, ValueError, TypeError, KeyError, IndexError, AttributeError, subprocess.TimeoutExpired,
            plistlib.InvalidFileException) as error:
        parser.exit(1, f"Shortcut audit failed ({type(error).__name__}); inspect the inputs privately.\n")


if __name__ == "__main__":
    main()
