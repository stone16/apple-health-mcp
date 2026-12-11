import hashlib
import json
from pathlib import Path
import plistlib
import re
import subprocess
import sys
import tempfile
import unittest

from build_shortcut import ENDPOINT, FIXTURE_TOKEN, build, identifier


def walk(value):
    yield value
    if isinstance(value, dict):
        for item in value.values():
            yield from walk(item)
    elif isinstance(value, list):
        for item in value:
            yield from walk(item)


def references(tree, name):
    return [item for item in walk(tree)
            if isinstance(item, dict) and item.get("OutputUUID") == identifier(name)]


class ShortcutTests(unittest.TestCase):
    def test_plists_match_frozen_bytes(self):
        for sleep, watch, digest in [
            (False, False, "5521b166452c97b1b63d996c78c0f6c5e4488679778ee11d445a2d3bff9fcde1"),
            (True, False, "593d49073eb20679e8a9ff1e64be52109e10955ccad4cdac4d67f9bf62cd4408"),
            (False, True, "2cc161ca6bb275b9d42820000d9a80c88c83f0d859031ea15bab5bb475e243c0"),
        ]:
            self.assertEqual(hashlib.sha256(plistlib.dumps(build(sleep, watch=watch))).hexdigest(), digest)

    def test_release_cli_and_watch_control_flow(self):
        script = Path(__file__).with_name("build_shortcut.py").resolve()
        with tempfile.TemporaryDirectory() as tmp:
            subprocess.run([sys.executable, script, "--with-sleep"], cwd=tmp, check=True)
            self.assertEqual((Path(tmp) / "Apple-Health-Sync-Sleep.shortcut").read_bytes(),
                             plistlib.dumps(build(True)))
            subprocess.run([sys.executable, script, "--watch"], cwd=tmp, check=True)
            candidate = (Path(tmp) / "Apple-Health-Sync-Watch.shortcut").read_bytes()
            self.assertEqual(candidate, plistlib.dumps(build(watch=True)))
            incompatible = subprocess.run([sys.executable, script, "--watch", "--with-sleep"],
                                          cwd=tmp, capture_output=True, check=False)
            self.assertEqual(incompatible.returncode, 2)
        workflow = plistlib.loads(candidate)
        self.assertEqual(workflow["WFWorkflowImportQuestions"], build()["WFWorkflowImportQuestions"])
        actions = [(a["WFWorkflowActionIdentifier"].removeprefix("is.workflow.actions."),
                    a["WFWorkflowActionParameters"]) for a in workflow["WFWorkflowActions"]]
        ids = [name for name, _ in actions]

        expected = [
            [("Steps", "count", "Day"), ("Walking + Running Distance", "km", "Day")],
            [("Active Calories", "kcal", "Day")], [("Exercise Time", "min", "Day")],
            [("Resting Heart Rate", "count/min", None)], [("Heart Rate Variability", "ms", None)],
            [("Stand Hour", None, None)], [("Sleep", None, None)], [("Weight", "kg", "Day")],
        ]
        pending = []
        posts = []
        for index, (name, params) in enumerate(actions):
            if name == "filter.health.quantity":
                filters = params["WFContentItemFilter"]["Value"]["WFActionParameterFilterTemplates"]
                label = filters[0]["Values"]["Enumeration"]["Value"]
                unit = params.get("WFHKSampleFilteringUnit")
                group = params.get("WFHKSampleFilteringGroupBy")
                self.assertEqual(filters[1]["Values"]["Number"], "9" if label == "Sleep" else "8")
                self.assertIs(params.get("WFHKSampleFilteringFillMissing"), False if group else None)
                pending.append((label, unit, group))
            if name == "downloadurl":
                self.assertEqual(pending, expected[len(posts)])
                pending.clear()
                posts.append(index)
        self.assertEqual(pending, [])
        self.assertEqual(len(posts), 8)
        caps = {"hrv": 1500, "stand": 400, "sleep": 1500}
        start = 14
        for key, post in zip(("base", "active_kcal", "exercise_min", "rhr", "hrv", "stand", "sleep", "weight_kg"), posts, strict=True):
            params = actions[post][1]
            self.assertEqual(params["UUID"], identifier(f"{key}-response"))
            if key in caps:
                self.assert_column_segment(actions[start:post + 1], key, caps[key])
            else:
                self.assertEqual(actions[post - 1][0], "text.combine")
                self.assertEqual(actions[post - 1][1]["UUID"], identifier(f"{key}-lines"))
                body, = params["WFJSONValues"]["Value"]["WFDictionaryFieldValueItems"]
                self.assertEqual(body["WFKey"]["Value"]["string"], "lines")
                self.assertEqual(len(references(body["WFValue"], f"{key}-lines")), 1)
            self.assertFalse(any(references(p, f"{key}-response") for _, p in actions[post + 1:]))
            start = post + 1
        self.assertEqual(ids.count("conditional"), 22)
        self.assertEqual([i for i, name in enumerate(ids) if name == "exit"], [5, 10])
        self.assertEqual(ids.count("getvalueforkey"), 0)
        resets = [p for n, p in actions if n == "setvariable"]
        self.assertEqual(len(resets), 5)
        for reset in resets:
            self.assertEqual(len(references(reset, "watch-window")), 1)

        current_date, = [p for n, p in actions if n == "date"]
        self.assertEqual(current_date, {
            "UUID": identifier("watch-now"), "WFDateActionMode": "Current Date",
        })
        self.assertNotIn("currentdate", ids)
        watch_date, = [p for n, p in actions if p.get("UUID") == identifier("watch-date")]
        self.assertEqual(list(watch_date["WFDate"]["Value"]["attachmentsByRange"].values()), [{
            "Type": "ActionOutput", "OutputUUID": identifier("watch-now"), "OutputName": "Date",
        }])
        self.assertEqual({p["UUID"]: p["WFRoundTo"] for n, p in actions if n == "round"}, {
            identifier("distance_km-quantity"): "Hundredths",
            identifier("active_kcal-quantity"): "Ones Place",
            identifier("exercise_min-quantity"): "Ones Place",
        })
        dates = [params["WFDateFormat"] for name, params in actions if name == "format.date"]
        self.assertEqual(dates.count("yyyy-MM-dd"), 6)
        self.assertEqual(dates.count("yyyy-MM-dd'T'HH:mm:ss.SSSXXXXX"), 1)
        self.assertEqual([p["WFNumberFormatDecimalPlaces"] for n, p in actions if n == "format.number"], [6, 6, 6])
        self.assertNotIn(b"VO2 Max", candidate)

    def assert_column_segment(self, actions, key, cap):
        names = [name for name, _ in actions]
        columns = {"start": "Start Date", "value": "Value"}
        if key == "sleep":
            columns["end"] = "End Date"
        combines = ["text.combine", "format.number", "text.combine"] if key == "hrv" else ["text.combine"] * len(columns)
        self.assertEqual(names, [
            "nothing", "filter.health.quantity", "count", "conditional", "dictionary", "conditional", "conditional",
            *combines, "dictionary", "conditional", "dictionary", "conditional", "conditional", "downloadurl",
        ])
        sample = "hrv_ms_sample" if key == "hrv" else key
        self.assertEqual(actions[1][1]["UUID"], identifier(sample))
        self.assertIs(actions[1][1]["WFContentItemLimitEnabled"], False)
        self.assertNotIn("WFContentItemLimitNumber", actions[1][1])
        self.assertEqual(actions[2][1]["WFCountType"], "Items")
        self.assertEqual(len(references(actions[2][1]["Input"], sample)), 1)
        for i, bound, group in ((3, cap, "over-cap"), (6, 0, "nonempty")):
            branch = actions[i][1]
            self.assertEqual(branch["GroupingIdentifier"], identifier(f"{key}-{group}"))
            self.assertEqual(branch["WFControlFlowMode"], 0)
            self.assertEqual(branch["WFCondition"], 2)
            self.assertEqual(branch["WFNumberValue"], bound)
            self.assertEqual(len(references(branch["WFInput"], f"{key}-count")), 1)
        self.assertEqual(actions[5][1]["GroupingIdentifier"], actions[3][1]["GroupingIdentifier"])
        self.assertEqual(actions[5][1]["WFControlFlowMode"], 1)
        self.assertEqual(actions[-5][1]["GroupingIdentifier"], actions[6][1]["GroupingIdentifier"])
        self.assertEqual(actions[-5][1]["WFControlFlowMode"], 1)
        self.assertEqual(actions[-3][1]["GroupingIdentifier"], actions[6][1]["GroupingIdentifier"])
        self.assertEqual(actions[-3][1]["WFControlFlowMode"], 2)
        self.assertEqual(actions[-2][1]["GroupingIdentifier"], actions[3][1]["GroupingIdentifier"])
        self.assertEqual(actions[-2][1]["WFControlFlowMode"], 2)
        self.assertEqual(actions[-2][1]["UUID"], identifier(f"{key}-body"))
        for name, p in actions:
            if name != "text.combine":
                continue
            column, = [col for col in columns if identifier(f"{key}-column-{col}") == p["UUID"]]
            self.assertEqual(p["WFTextSeparator"], "New Lines")
            self.assertEqual(p["text"]["WFSerializationType"], "WFTextTokenAttachment")
            attr = p["text"]
            if key == "hrv" and column == "value":
                self.assertEqual(len(references(attr, f"{sample}-quantity")), 1)
                number, = [params for action, params in actions if action == "format.number"]
                self.assertEqual(number["WFNumberFormatDecimalPlaces"], 6)
                attr = number["WFNumber"]
            self.assertEqual(len(references(attr, sample)), 1)
            ag = attr["Value"]["Aggrandizements"]
            self.assertEqual(ag[0], {"Type": "WFPropertyVariableAggrandizement",
                                     "PropertyName": columns[column], "PropertyUserInfo": 0})
            self.assertEqual(ag[1:], [] if column == "value" else [{
                "Type": "WFDateFormatVariableAggrandizement",
                "WFDateFormatStyle": "Custom", "WFDateFormat": "yyyy-MM-dd'T'HH:mm:ss.SSSXXXXX",
                "WFISO8601IncludeTime": False,
            }])
        for i in (4, len(actions) - 6, len(actions) - 4):
            items = actions[i][1]["WFItems"]["Value"]["WFDictionaryFieldValueItems"]
            body = {item["WFKey"]["Value"]["string"]: item for item in items}
            self.assertEqual(set(body), set(columns))
            for column in columns:
                value = body[column]["WFValue"]
                if i in (4, len(actions) - 4):
                    self.assertEqual(value["Value"], {"string": "", "attachmentsByRange": {}})
                else:
                    self.assertEqual(len(references(value, f"{key}-column-{column}")), 1)
        items = actions[-1][1]["WFJSONValues"]["Value"]["WFDictionaryFieldValueItems"]
        body = {item["WFKey"]["Value"]["string"]: item for item in items}
        self.assertEqual(set(body), {"lines", "count", *columns})
        self.assertEqual(body["count"]["WFItemType"], 3)
        self.assertEqual(len(references(body["count"]["WFValue"], f"{key}-count")), 1)
        self.assertEqual(len(references(body["lines"]["WFValue"], "watch-window")), 1)
        self.assertEqual(body["lines"]["WFValue"]["Value"]["string"], f"\ufffc\nwatch_columns_v1|{key}")
        for column in columns:
            ref, = references(body[column]["WFValue"], f"{key}-body")
            self.assertEqual(ref["Aggrandizements"], [{
                "Type": "WFDictionaryValueVariableAggrandizement", "DictionaryKey": column,
            }])

    def test_determinism_and_health_fields(self):
        for sleep in (False, True):
            with self.subTest(sleep=sleep):
                workflow = build(sleep)
                self.assertEqual(plistlib.dumps(workflow), plistlib.dumps(build(sleep)))
                actions = workflow["WFWorkflowActions"]
                finds = [action["WFWorkflowActionParameters"] for action in actions
                         if action["WFWorkflowActionIdentifier"].endswith(".filter.health.quantity")]
                self.assertEqual(len(finds), 3 if sleep else 2)
                expected = [("Steps", "count"), ("Walking + Running Distance", "km")]
                if sleep:
                    expected.append(("Sleep", None))
                for find, (label, unit) in zip(finds, expected, strict=True):
                    predicates = find["WFContentItemFilter"]["Value"]["WFActionParameterFilterTemplates"]
                    self.assertEqual(predicates[0]["Values"]["Enumeration"],
                                     {"Value": label, "WFSerializationType": "WFStringSubstitutableState"})
                    self.assertEqual(find.get("WFHKSampleFilteringUnit"), unit)
                    self.assertEqual(find.get("WFHKSampleFilteringGroupBy"), "Day" if unit else None)
                names = {item["PropertyName"] for item in walk(actions) if isinstance(item, dict)
                         and item.get("Type") == "WFPropertyVariableAggrandizement"}
                self.assertEqual(names, {"Start Date", "End Date", "Value", "Duration"} if sleep
                                 else {"Start Date", "Value"})
                self.assertNotIn(b"Active Calories", plistlib.dumps(workflow))

    def test_import_guards_and_credential_reference_graph(self):
        token_cases = json.loads((Path(__file__).resolve().parents[1] / "test" /
                                  "shortcut-token-cases.json").read_text())
        candidates = (("base", build()), ("sleep", build(True)), ("watch", build(watch=True)))
        for variant, workflow in candidates:
            with self.subTest(variant=variant):
                actions = workflow["WFWorkflowActions"]
                questions = workflow["WFWorkflowImportQuestions"]
                ids = [a["WFWorkflowActionIdentifier"].removeprefix("is.workflow.actions.") for a in actions]
                self.assertEqual(ids[:12], ["gettext", "gettext",
                                           "text.match", "conditional", "alert", "exit", "conditional",
                                           "text.match", "conditional", "alert", "exit", "conditional"])
                self.assertEqual(len(questions), 2)
                for question, name, default in zip(questions, ("endpoint", "token"),
                                                   (ENDPOINT, "Paste your API token"), strict=True):
                    self.assertEqual(question["Category"], "Parameter")
                    self.assertEqual(question["ParameterKey"], "WFTextActionText")
                    self.assertEqual(question["DefaultValue"], default)
                    index = question["ActionIndex"]
                    self.assertEqual(ids[index], "gettext")
                    params = actions[index]["WFWorkflowActionParameters"]
                    self.assertEqual(params["UUID"], identifier(name))
                    self.assertEqual(params["WFTextActionText"]["Value"],
                                     {"string": default, "attachmentsByRange": {}})
                self.assertNotIn("ASK_EACH_RUN", list(walk(workflow)))

                url_ok = ["https://worker.example.net:8443/ingest", "https://worker.example.net/ingest",
                          "https://apple-health-mcp-hosted.example.workers.dev/ingest"]
                url_bad = ["", ENDPOINT, "https://your-worker.example:443/ingest",
                           "http://worker.example.net/ingest", "https://worker.example.net/ingest?x=1",
                           "https://worker.example.net/ingest#fragment", "https://worker.example.net/ingest\n",
                           "https://user@worker.example.net/ingest", "https://worker.example.net/ingest/extra"]
                for index, name, label, valid, invalid in (
                    (2, "endpoint", "url", url_ok, url_bad),
                    (7, "token", "token", token_cases["valid"], token_cases["invalid"]),
                ):
                    matcher, guard, alert, _, end = [
                        a["WFWorkflowActionParameters"] for a in actions[index:index + 5]
                    ]
                    self.assertEqual(matcher["UUID"], identifier(f"checked-{label}"))
                    self.assertEqual(len(references(matcher["text"], name)), 1)
                    self.assertTrue(matcher["WFMatchTextCaseSensitive"])
                    pattern = matcher["WFMatchTextPattern"]
                    self.assertTrue(pattern.startswith(r"\A") and pattern.endswith(r"\z"))
                    regex = re.compile(pattern.removesuffix(r"\z"))
                    self.assertTrue(all(regex.fullmatch(value) for value in valid))
                    self.assertFalse(any(regex.fullmatch(value) for value in invalid))
                    self.assertEqual(guard["WFCondition"], 101)
                    self.assertEqual((guard["WFControlFlowMode"], end["WFControlFlowMode"]), (0, 2))
                    self.assertEqual(guard["GroupingIdentifier"], end["GroupingIdentifier"])
                    self.assertEqual(references(workflow, f"checked-{label}"),
                                     [guard["WFInput"]["Variable"]["Value"]])
                    self.assertEqual(alert["WFAlertActionTitle"], "Sync setup")
                    self.assertIsInstance(alert["WFAlertActionMessage"], str)
                    self.assertNotIn("OutputUUID", repr(alert))
                    self.assertFalse(alert["WFAlertActionCancelButtonShown"])
                self.assertGreaterEqual(ids.index("filter.health.quantity"), 12)
                self.assertGreater(ids.index("downloadurl"), ids.index("filter.health.quantity"))
                self.assertEqual(ids.count("alert"), 2)

                permitted = references(actions[7], "token")
                posts = [a["WFWorkflowActionParameters"] for a, name in zip(actions, ids, strict=True)
                         if name == "downloadurl"]
                self.assertEqual(len(posts), 8 if variant == "watch" else 1)
                for post in posts:
                    self.assertEqual(post["WFHTTPMethod"], "POST")
                    self.assertEqual(post["WFHTTPBodyType"], "JSON")
                    headers = post["WFHTTPHeaders"]["Value"]["WFDictionaryFieldValueItems"]
                    by_name = {header["WFKey"]["Value"]["string"]: header["WFValue"]["Value"]
                               for header in headers}
                    self.assertEqual(len(headers), 5)
                    self.assertEqual(by_name["X-Sync-Source"]["string"], f"shortcut_{variant}")
                    segment = next((k for k in ("base", "active_kcal", "exercise_min", "rhr", "hrv", "stand", "sleep", "weight_kg")
                                    if post["UUID"] == identifier(f"{k}-response")), None)
                    self.assertEqual(by_name["X-Sync-Segment"]["string"],
                                     segment if variant == "watch" else "base" if variant == "base" else "all")
                    self.assertEqual({k: v for k, v in by_name.items() if not k.startswith("X-Sync-")}, {
                        "Authorization": {"string": "Bearer \ufffc", "attachmentsByRange": {
                            "{7, 1}": {"Type": "ActionOutput", "OutputUUID": identifier("token"),
                                       "OutputName": "Text"},
                        }},
                        "Content-Type": {"string": "application/json", "attachmentsByRange": {}},
                        "User-Agent": {"string": "apple-health-mcp-shortcut/1.0", "attachmentsByRange": {}},
                    })
                    permitted.extend(references(by_name["Authorization"], "token"))
                    self.assertEqual(len(references(post["WFURL"], "endpoint")), 1)
                    self.assertFalse(references(post["WFJSONValues"], "token"))
                self.assertEqual(references(workflow, "token"), permitted)

    def test_production_success_is_silent_and_has_no_diagnostics(self):
        for workflow in (build(), build(True), build(watch=True)):
            actions = workflow["WFWorkflowActions"]
            ids = {a["WFWorkflowActionIdentifier"].removeprefix("is.workflow.actions.") for a in actions}
            self.assertFalse(ids & {"ask", "choosefrommenu", "showresult", "notification",
                                    "output", "exitwithresult"})
            self.assertFalse(any(any(word in name for word in ("file", "clipboard", "note")) for name in ids))
            self.assertEqual(actions[-1], {
                "WFWorkflowActionIdentifier": "is.workflow.actions.nothing",
                "WFWorkflowActionParameters": {},
            })
            values = list(walk(actions))
            for diagnostic in ("Report", "written", identifier("summary"), FIXTURE_TOKEN):
                self.assertNotIn(diagnostic, values)

    def test_request_body_and_row_graph(self):
        for sleep in (False, True):
            with self.subTest(sleep=sleep):
                actions = plistlib.loads(plistlib.dumps(build(sleep)))["WFWorkflowActions"]
                entries = [(a["WFWorkflowActionIdentifier"].removeprefix("is.workflow.actions."),
                            a["WFWorkflowActionParameters"]) for a in actions]
                for metric in ("steps", "distance_km", "sleep") if sleep else ("steps", "distance_km"):
                    group = [(i, p) for i, (name, p) in enumerate(entries)
                             if name == "repeat.each" and p["GroupingIdentifier"] == identifier(f"{metric}-repeat")]
                    (start, repeat), (end, stop) = group
                    self.assertEqual((repeat["WFControlFlowMode"], stop["WFControlFlowMode"]), (0, 2))
                    self.assertEqual(repeat["WFInput"]["Value"]["OutputUUID"], identifier(metric))
                    interior = dict(entries[start + 1:end])
                    line = interior["gettext"]["WFTextActionText"]["Value"]
                    self.assertTrue(line["string"].startswith(f"{metric}|"))
                    date_formats = [p for name, p in entries[start + 1:end] if name == "format.date"]
                    self.assertEqual(len(date_formats), 2 if metric == "sleep" else 1)
                    for date_format, property_name in zip(date_formats, ("Start Date", "End Date")):
                        fmt = "yyyy-MM-dd'T'HH:mm:ssXXXXX" if metric == "sleep" else "yyyy-MM-dd"
                        self.assertEqual(date_format["WFDateFormat"], fmt)
                        self.assertNotIn("WFDateFormatString", date_format)
                        self.assertEqual(date_format["WFDateFormatStyle"], "Custom")
                        source, = date_format["WFDate"]["Value"]["attachmentsByRange"].values()
                        self.assertEqual(source["VariableName"], "Repeat Item")
                        self.assertEqual(source["Aggrandizements"][0]["PropertyName"], property_name)
                        offset = len(metric) + (1 if property_name == "Start Date" else 3)
                        self.assertEqual(line["attachmentsByRange"][f"{{{offset}, 1}}"], {
                            "Type": "ActionOutput", "OutputUUID": date_format["UUID"],
                            "OutputName": "Formatted Date",
                        })
                    self.assertEqual(interior["appendvariable"]["WFVariableName"], "Lines")
                    self.assertEqual(interior["appendvariable"]["WFInput"]["Value"]["OutputUUID"],
                                     identifier(f"{metric}-line"))
                combine = dict(entries)["text.combine"]
                self.assertEqual(combine["text"]["Value"]["VariableName"], "Lines")
                self.assertEqual(combine["WFTextSeparator"], "New Lines")
                post = dict(entries)["downloadurl"]
                self.assertNotIn("WFRequestVariable", post)
                field, = post["WFJSONValues"]["Value"]["WFDictionaryFieldValueItems"]
                self.assertEqual(field["WFItemType"], 0)
                self.assertEqual(field["WFKey"]["Value"]["string"], "lines")
                self.assertEqual(field["WFValue"]["Value"], {
                    "string": "\ufffc", "attachmentsByRange": {
                        "{0, 1}": {"Type": "ActionOutput", "OutputUUID": combine["UUID"],
                                    "OutputName": "Combined Text"},
                    },
                })

    def test_native_fixture_keeps_diagnostic_output(self):
        for mode in ("populated", "empty"):
            with self.subTest(mode=mode):
                fixture = build(fixture=mode, fixture_url="http://127.0.0.1:18782/ingest")
                actions = fixture["WFWorkflowActions"]
                entries = {p["UUID"]: (a["WFWorkflowActionIdentifier"], p)
                           for a in actions if "UUID" in (p := a["WFWorkflowActionParameters"])}
                for metric in ("steps", "distance_km"):
                    action, count = entries[identifier(f"{metric}-count")]
                    self.assertTrue(action.endswith(".count"))
                    self.assertEqual(count["WFCountType"], "Items")
                    self.assertEqual(count["Input"]["Value"]["OutputUUID"], identifier(metric))
                lookup = entries[identifier("written")][1]
                self.assertEqual(lookup["WFInput"]["Value"]["OutputUUID"], identifier("response"))
                self.assertEqual(lookup["WFDictionaryKey"]["Value"]["string"], "written")
                summary = entries[identifier("summary")][1]["WFTextActionText"]["Value"]
                self.assertEqual(summary["string"],
                                 "讀到步數樣本條數：\ufffc\n距離樣本條數：\ufffc\n伺服器 written 天數：\ufffc")
                refs = list(summary["attachmentsByRange"].values())
                self.assertEqual([ref["OutputUUID"] for ref in refs],
                                 [identifier(name) for name in ("steps-count", "distance_km-count", "written")])
                self.assertEqual(refs[-1]["Aggrandizements"], [{"Type": "WFCoercionVariableAggrandizement",
                                                                "CoercionItemClass": "WFNumberContentItem"}])
                self.assertTrue(actions[-1]["WFWorkflowActionIdentifier"].endswith(".gettext"))
                self.assertEqual(len(references(actions[-1], "summary")), 1)
                self.assertNotIn("is.workflow.actions.showresult", list(walk(actions)))

    def test_native_fixture_uses_shared_guard_and_request_actions(self):
        url = "http://127.0.0.1:18782/ingest"
        for mode, lengths in (("populated", [2, 1]), ("empty", [0, 0])):
            fixture = build(fixture=mode, fixture_url=url)
            self.assertEqual(fixture["WFWorkflowImportQuestions"], [])
            actions = fixture["WFWorkflowActions"]
            by_kind = lambda seq, kind: [action["WFWorkflowActionParameters"]
                                         for action in seq if action["WFWorkflowActionIdentifier"].endswith("." + kind)]
            self.assertEqual([len(p["WFItems"]) for p in by_kind(actions, "list")], lengths)
            self.assertFalse(by_kind(actions, "filter.health.quantity"))
            self.assertFalse(by_kind(actions, "ask"))
            production = build()["WFWorkflowActions"]
            for kind in ("appendvariable", "text.combine"):
                self.assertEqual(by_kind(actions, kind), by_kind(production, kind))
            fixture_post, = by_kind(actions, "downloadurl")
            production_post, = by_kind(production, "downloadurl")
            self.assertEqual(fixture_post["WFJSONValues"], production_post["WFJSONValues"])
            self.assertEqual(fixture_post["WFURL"], production_post["WFURL"])
            header_items = lambda post: post["WFHTTPHeaders"]["Value"]["WFDictionaryFieldValueItems"]
            self.assertEqual(header_items(fixture_post), [
                item for item in header_items(production_post)
                if not item["WFKey"]["Value"]["string"].startswith("X-Sync-")
            ])
            self.assertEqual(by_kind(actions, "text.match")[1], by_kind(production, "text.match")[1])
        with self.assertRaises(ValueError):
            build(fixture="empty", fixture_url="https://public.example/ingest")


if __name__ == "__main__":
    unittest.main()
