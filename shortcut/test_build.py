import plistlib
import re
import unittest

from build_shortcut import ENDPOINT, SENTINEL, build, identifier


def walk(value):
    yield value
    if isinstance(value, dict):
        for item in value.values():
            yield from walk(item)
    elif isinstance(value, list):
        for item in value:
            yield from walk(item)


class ShortcutTests(unittest.TestCase):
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
        for sleep in (False, True):
            workflow = plistlib.loads(plistlib.dumps(build(sleep)))
            actions = workflow["WFWorkflowActions"]
            questions = workflow["WFWorkflowImportQuestions"]
            self.assertEqual([(q["ActionIndex"], q["ParameterKey"], q["DefaultValue"]) for q in questions],
                             [(0, "WFTextActionText", ENDPOINT), (1, "WFTextActionText", SENTINEL)])
            self.assertIn("Never paste", questions[1]["Text"])
            self.assertEqual(sum(value == SENTINEL for value in walk(workflow)), 3)
            ids = [action["WFWorkflowActionIdentifier"].removeprefix("is.workflow.actions.") for action in actions]
            self.assertEqual(ids[:10], ["gettext", "gettext", "conditional", "alert", "exit", "conditional",
                                       "text.match", "conditional", "alert", "exit"])
            matcher = actions[6]["WFWorkflowActionParameters"]
            self.assertEqual(matcher["text"], {
                "WFSerializationType": "WFTextTokenString",
                "Value": {"string": "\ufffc", "attachmentsByRange": {
                    "{0, 1}": {"Type": "ActionOutput", "OutputUUID": identifier("endpoint"),
                               "OutputName": "Text"},
                }},
            })
            pattern = matcher["WFMatchTextPattern"].removesuffix(r"\z")
            self.assertIsNone(re.fullmatch(pattern, ENDPOINT))
            self.assertIsNone(re.fullmatch(pattern, "https://your-worker.example:443/ingest"))
            self.assertIsNone(re.fullmatch(pattern, "http://127.0.0.1:18782/ingest"))
            self.assertIsNotNone(re.fullmatch(pattern, "https://worker.example.net:8443/ingest"))
            self.assertTrue(matcher["WFMatchTextCaseSensitive"])
            guard = actions[7]["WFWorkflowActionParameters"]
            self.assertEqual(guard["WFCondition"], 101)
            self.assertEqual(guard["WFInput"]["Variable"]["Value"]["OutputUUID"], matcher["UUID"])
            self.assertLess(ids.index("exit", 7), ids.index("ask"))
            self.assertEqual(ids.count("ask"), 1)
            self.assertLess(ids.index("ask"), ids.index("filter.health.quantity"))
            self.assertFalse(any(any(word in name for word in ("file", "clipboard", "note")) for name in ids))
            ask = actions[ids.index("ask")]["WFWorkflowActionParameters"]
            self.assertEqual(ask["WFInputType"], "Text")
            self.assertFalse(ask["WFAllowsMultilineText"])
            self.assertNotIn("WFAskActionDefaultAnswer", ask)
            post = actions[ids.index("downloadurl")]["WFWorkflowActionParameters"]
            self.assertEqual(post["WFHTTPMethod"], "POST")
            self.assertEqual(post["WFHTTPBodyType"], "JSON")
            for uuid, expected_branch in (("token", post["WFHTTPHeaders"]), ("sentinel", actions[2])):
                references = lambda tree: [item for item in walk(tree) if isinstance(item, dict)
                                           and item.get("OutputUUID") == identifier(uuid)]
                self.assertEqual(len(references(workflow)), 1)
                self.assertEqual(references(workflow), references(expected_branch))
            headers = post["WFHTTPHeaders"]["Value"]["WFDictionaryFieldValueItems"]
            self.assertEqual([(header["WFKey"]["Value"]["string"], header["WFValue"]["Value"]["string"])
                              for header in headers], [
                                 ("Authorization", "Bearer \ufffc"),
                                 ("Content-Type", "application/json"),
                                 ("User-Agent", "apple-health-mcp-shortcut/1.0"),
                             ])
            self.assertEqual(headers[0]["WFKey"]["Value"]["string"], "Authorization")
            self.assertEqual(headers[0]["WFValue"]["Value"]["string"], "Bearer \ufffc")
            url_refs = [item["OutputUUID"] for item in walk(post["WFURL"])
                        if isinstance(item, dict) and "OutputUUID" in item]
            self.assertEqual(url_refs, [identifier("endpoint")])
            for action, name in zip(actions, ids, strict=True):
                if name in ("alert", "notification"):
                    self.assertNotIn("OutputUUID", repr(action))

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

    def test_shows_sample_counts_and_server_written_without_exposing_inputs(self):
        for sleep in (False, True):
            with self.subTest(sleep=sleep):
                entries = {p["UUID"]: (a["WFWorkflowActionIdentifier"], p)
                           for a in build(sleep)["WFWorkflowActions"]
                           if "UUID" in (p := a["WFWorkflowActionParameters"])}
                actions = build(sleep)["WFWorkflowActions"]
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
                self.assertTrue(actions[-1]["WFWorkflowActionIdentifier"].endswith(".showresult"))
                show = actions[-1]["WFWorkflowActionParameters"]["Text"]["Value"]
                self.assertEqual(show["attachmentsByRange"]["{0, 1}"]["OutputUUID"], identifier("summary"))

    def test_native_fixture_uses_shared_request_and_result_actions(self):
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
            for kind in ("appendvariable", "text.combine", "getvalueforkey", "showresult"):
                self.assertEqual(by_kind(actions, kind), by_kind(production, kind))
            fixture_post, = by_kind(actions, "downloadurl")
            production_post, = by_kind(production, "downloadurl")
            self.assertEqual(fixture_post["WFJSONValues"], production_post["WFJSONValues"])
            self.assertEqual(fixture_post["WFURL"], production_post["WFURL"])
        with self.assertRaises(ValueError):
            build(fixture="empty", fixture_url="https://public.example/ingest")


if __name__ == "__main__":
    unittest.main()
