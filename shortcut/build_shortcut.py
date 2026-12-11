"""Build unsigned Shortcuts candidates using only Python's standard library."""

import argparse
import plistlib
import re
import uuid
from pathlib import Path


ENDPOINT = "https://YOUR-WORKER.example/ingest"
TOKEN_PLACEHOLDER = "Paste your API token"
FIXTURE_TOKEN = "synthetic-native-shortcuts-local-only-token"
TOKEN_PATTERN = r"\A[A-Za-z0-9._~+/=\-]{32,}\z"
WORKER_URL_PATTERN = (
    r"\Ahttps://(?!(?i:YOUR-WORKER\.example)(?=[:/]))"
    r"[A-Za-z0-9](?:[A-Za-z0-9.\-]*[A-Za-z0-9])?(?::[0-9]{1,5})?/ingest\z"
)
FIXTURE_URL_PATTERN = r"\Ahttp://127\.0\.0\.1:[0-9]{1,5}/ingest\z"



def identifier(name):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, f"apple-health-mcp/{name}")).upper()


def serialized(kind, value):
    return {"WFSerializationType": kind, "Value": value}


def output(name, label):
    return {"Type": "ActionOutput", "OutputUUID": identifier(name), "OutputName": label}


def attachment(ref):
    return serialized("WFTextTokenAttachment", ref)


def text(*parts):
    string = ""
    attachments = {}
    for part in parts:
        if isinstance(part, str):
            string += part
        else:
            index = len(string.encode("utf-16-le")) // 2
            attachments[f"{{{index}, 1}}"] = part
            string += "\ufffc"
    return serialized("WFTextTokenString", {"string": string, "attachmentsByRange": attachments})


def dictionary(**entries):
    return serialized("WFDictionaryFieldValue", {"WFDictionaryFieldValueItems": [
        {"WFItemType": 0, "WFKey": text(key), "WFValue": value}
        for key, value in entries.items()
    ]})


def column_payload(lines, count, **columns):
    body = dictionary(lines=lines, **columns)
    body["Value"]["WFDictionaryFieldValueItems"].insert(1, {
        "WFItemType": 3, "WFKey": text("count"), "WFValue": attachment(count),
    })
    return body


def property_ref(name):
    aggrandizements = [{"Type": "WFPropertyVariableAggrandizement",
                        "PropertyName": name, "PropertyUserInfo": 0}]
    return {"Type": "Variable", "VariableName": "Repeat Item", "Aggrandizements": aggrandizements}


def health_filter(kind, days):
    return serialized("WFContentPredicateTableTemplate", {
        "WFActionParameterFilterPrefix": 1,
        "WFContentPredicateBoundedDate": False,
        "WFActionParameterFilterTemplates": [
            {"Property": "Type", "Operator": 4, "Bounded": True, "Removable": False,
             "Values": {"Enumeration": serialized("WFStringSubstitutableState", kind)}},
            {"Property": "Start Date", "Operator": 1001, "Bounded": True, "Removable": True,
             "Values": {"Number": str(days), "Unit": 16}},
        ],
    })


BASE_METRICS = (("steps", "Steps", "count"), ("distance_km", "Walking + Running Distance", "km"))
WATCH_COLUMN_CAPS = {"hrv": 1500, "stand": 400, "sleep": 1500}
WATCH_DATETIME = "yyyy-MM-dd'T'HH:mm:ss.SSSXXXXX"
WATCH_SEGMENTS = (
    ("base", BASE_METRICS),
    ("active_kcal", (("active_kcal", "Active Calories", "kcal"),)),
    ("exercise_min", (("exercise_min", "Exercise Time", "min"),)),
    ("rhr", (("resting_hr_sample", "Resting Heart Rate", "count/min"),)),
    ("hrv", (("hrv_ms_sample", "Heart Rate Variability", "ms"),)),
    ("stand", (("stand", "Stand Hour", None),)),
    ("sleep", (("sleep", "Sleep", None),)),
    ("weight_kg", (("weight_kg", "Weight", "kg"),)),
)


def build(with_sleep=False, *, watch=False, fixture=None, fixture_url=None):
    if watch and (with_sleep or fixture is not None):
        raise ValueError("Watch mode is separate from Sleep mode and native fixtures.")
    if fixture is not None and (with_sleep or not re.fullmatch(
        FIXTURE_URL_PATTERN.removesuffix(r"\z"), fixture_url or ""
    )):
        raise ValueError("Native fixtures require a loopback URL and the base shortcut.")

    actions = []

    def add(action, name=None, **params):
        if name:
            params["UUID"] = identifier(name)
        actions.append({"WFWorkflowActionIdentifier": f"is.workflow.actions.{action}",
                        "WFWorkflowActionParameters": params})

    def branch(group, mode, **params):
        add("conditional", GroupingIdentifier=identifier(group), WFControlFlowMode=mode, **params)

    def stop_unless_valid(group, ref, condition, *, message=None, **params):
        branch(group, 0, WFInput={"Type": "Variable", "Variable": attachment(ref)},
               WFCondition=condition, **params)
        if message is not None:
            add("alert", WFAlertActionTitle="Sync setup", WFAlertActionMessage=message,
                WFAlertActionCancelButtonShown=False)
        add("exit")
        branch(group, 2)

    def format_date(name, source, pattern):
        add("format.date", name, WFDate=text(source),
            WFDateFormatStyle="Custom", WFDateFormat=pattern)
        return output(name, "Formatted Date")

    def post(lines, response_name, source, segment, *, body=None):
        headers = {"Content-Type": text("application/json"), "User-Agent": text("apple-health-mcp-shortcut/1.0")}
        if fixture is None:
            headers.update({"X-Sync-Source": text(source), "X-Sync-Segment": text(segment)})
        add("downloadurl", response_name, WFURL=text(output("endpoint", "Text")), WFHTTPMethod="POST",
            WFHTTPBodyType="JSON", WFHTTPHeaders=dictionary(
                Authorization=text("Bearer ", output("token", "Text")),
                **headers,
            ),
            WFJSONValues=dictionary(lines=text(lines)) if body is None else body)

    def response_field(response_name, key, name):
        add("getvalueforkey", name, WFInput=attachment(output(response_name, "Contents of URL")),
            WFDictionaryKey=text(key), WFGetDictionaryValueType="Value")
        ref = output(name, "Dictionary Value")
        ref["Aggrandizements"] = [{"Type": "WFCoercionVariableAggrandizement",
                                  "CoercionItemClass": "WFNumberContentItem"}]
        return ref

    def start_repeat(metric, samples):
        group = identifier(f"{metric}-repeat")
        add("repeat.each", GroupingIdentifier=group, WFControlFlowMode=0, WFInput=attachment(samples))
        return group

    def append_line(metric, parts):
        add("gettext", f"{metric}-line", WFTextActionText=text(*parts))
        add("appendvariable", WFVariableName="Lines", WFInput=attachment(output(f"{metric}-line", "Text")))

    def collect_columns(key, metric, kind, unit):
        params = {"WFContentItemFilter": health_filter(kind, 9 if key == "sleep" else 8),
                  "WFContentItemLimitEnabled": False}
        if unit:
            params["WFHKSampleFilteringUnit"] = unit
        add("nothing")
        add("filter.health.quantity", metric, **params)
        samples = output(metric, "Health Samples")
        add("count", f"{key}-count", Input=attachment(samples), WFCountType="Items")
        count = output(f"{key}-count", "Count")
        count_input = {"Type": "Variable", "Variable": attachment(count)}
        lines = text(output("watch-window", "Text"), f"\nwatch_columns_v1|{key}")
        props = {"start": "Start Date"}
        if key == "sleep":
            props["end"] = "End Date"
        props["value"] = "Value"

        # Count the unlimited Find output. Neither an empty nor an oversized
        # collection needs any work on individual samples.
        cap = f"{key}-over-cap"
        nonempty = f"{key}-nonempty"
        empty_columns = dictionary(**{column: text("") for column in props})
        branch(cap, 0, WFInput=count_input, WFCondition=2, WFNumberValue=WATCH_COLUMN_CAPS[key])
        add("dictionary", WFItems=empty_columns)
        branch(cap, 1)
        branch(nonempty, 0, WFInput=count_input, WFCondition=2, WFNumberValue=0)
        columns = {}
        for column, prop in props.items():
            ref = {**samples, "Aggrandizements": property_ref(prop)["Aggrandizements"]}
            if column != "value":
                ref["Aggrandizements"].append({
                    "Type": "WFDateFormatVariableAggrandizement",
                    "WFDateFormatStyle": "Custom", "WFDateFormat": WATCH_DATETIME,
                    "WFISO8601IncludeTime": False,
                })
            elif key == "hrv":
                add("format.number", f"{metric}-quantity", WFNumber=attachment(ref),
                    WFNumberFormatDecimalPlaces=6)
                ref = output(f"{metric}-quantity", "Formatted Number")
            add("text.combine", f"{key}-column-{column}", text=attachment(ref), WFTextSeparator="New Lines")
            columns[column] = text(output(f"{key}-column-{column}", "Combined Text"))
        add("dictionary", WFItems=dictionary(**columns))
        branch(nonempty, 1)
        add("dictionary", WFItems=empty_columns)
        branch(nonempty, 2, UUID=identifier(f"{key}-columns"))
        branch(cap, 2, UUID=identifier(f"{key}-body"))
        columns = {column: text({
            **output(f"{key}-body", "If Result"),
            "Aggrandizements": [{"Type": "WFDictionaryValueVariableAggrandizement", "DictionaryKey": column}],
        }) for column in props}
        post(None, f"{key}-response", "shortcut_watch", key, body=column_payload(lines, count, **columns))

    def collect_watch(key, metrics):
        add("setvariable", WFVariableName="Lines", WFInput=attachment(output("watch-window", "Text")))
        for metric, kind, unit in metrics:
            raw = metric.endswith("_sample")
            params = {"WFContentItemFilter": health_filter(kind, 8),
                      "WFContentItemLimitEnabled": False}
            if unit:
                params["WFHKSampleFilteringUnit"] = unit
                if not raw:
                    params.update(WFHKSampleFilteringGroupBy="Day", WFHKSampleFilteringFillMissing=False)
            add("nothing")
            add("filter.health.quantity", metric, **params)
            samples = output(metric, "Health Samples")
            group = start_repeat(metric, samples)
            pattern = WATCH_DATETIME if raw else "yyyy-MM-dd"
            start = format_date(f"{metric}-start", property_ref("Start Date"), pattern)
            value = property_ref("Value")
            if metric.endswith("_sample") or metric == "weight_kg":
                add("format.number", f"{metric}-quantity", WFNumber=attachment(value),
                    WFNumberFormatDecimalPlaces=6)
                value = output(f"{metric}-quantity", "Formatted Number")
            elif metric in ("distance_km", "active_kcal", "exercise_min"):
                add("round", f"{metric}-quantity", WFInput=attachment(value),
                    WFRoundTo="Hundredths" if metric == "distance_km" else "Ones Place", WFRoundMode="Normal")
                value = output(f"{metric}-quantity", "Rounded Number")
            parts = [f"{metric}|", start, "|", value]
            append_line(metric, parts)
            add("repeat.each", GroupingIdentifier=group, WFControlFlowMode=2)
        add("text.combine", f"{key}-lines", text=attachment({"Type": "Variable", "VariableName": "Lines"}),
            WFTextSeparator="New Lines")
        post(output(f"{key}-lines", "Combined Text"), f"{key}-response", "shortcut_watch", key)

    add("gettext", "endpoint", WFTextActionText=text(fixture_url if fixture is not None else ENDPOINT))
    add("gettext", "token", WFTextActionText=text(FIXTURE_TOKEN if fixture is not None else TOKEN_PLACEHOLDER))
    add("text.match", "checked-url", text=text(output("endpoint", "Text")),
        WFMatchTextPattern=FIXTURE_URL_PATTERN if fixture is not None else WORKER_URL_PATTERN,
        WFMatchTextCaseSensitive=True)
    stop_unless_valid("url-guard", output("checked-url", "Matches"), 101,
                      message="Replace the example address with your HTTPS Worker URL ending in /ingest.")
    add("text.match", "checked-token", text=text(output("token", "Text")),
        WFMatchTextPattern=TOKEN_PATTERN, WFMatchTextCaseSensitive=True)
    stop_unless_valid("token-guard", output("checked-token", "Matches"), 101,
                      message="Edit this shortcut and enter your Worker API token in the second Text action.")

    if watch:
        add("date", "watch-now", WFDateActionMode="Current Date")
        date = format_date("watch-date", output("watch-now", "Date"), "yyyy-MM-dd")
        add("gettext", "watch-window", WFTextActionText=text("watch_window|", date))
        for key, metrics in WATCH_SEGMENTS:
            if key in WATCH_COLUMN_CAPS:
                (metric, kind, unit), = metrics
                collect_columns(key, metric, kind, unit)
            else:
                collect_watch(key, metrics)
    else:
        add("gettext", "empty-lines", WFTextActionText=text(" "))
        add("setvariable", WFVariableName="Lines", WFInput=attachment(output("empty-lines", "Text")))
        metrics = list(BASE_METRICS)
        if with_sleep:
            metrics.append(("sleep", "Sleep", None))
        for metric, kind, unit in metrics:
            params = {"WFContentItemFilter": health_filter(kind, 8 if unit else 9),
                      "WFContentItemLimitEnabled": False}
            if unit:
                params.update(WFHKSampleFilteringGroupBy="Day", WFHKSampleFilteringUnit=unit,
                              WFHKSampleFilteringFillMissing=False)
            add("nothing")
            if fixture is None:
                add("filter.health.quantity", metric, **params)
                samples = output(metric, "Health Samples")
                date_source = property_ref("Start Date")
                value = property_ref("Value")
            else:
                dates = ["2001-02-03", "2001-02-04"] if metric == "steps" else ["2001-02-03"]
                add("list", metric, WFItems=dates if fixture == "populated" else [])
                samples = output(metric, "List")
                date_source = {"Type": "Variable", "VariableName": "Repeat Item"}
                add("number", f"{metric}-fixture-value", WFNumberActionNumber=27 if metric == "steps" else 1.25)
                value = output(f"{metric}-fixture-value", "Number")
            if fixture is not None:
                add("count", f"{metric}-count", Input=attachment(samples), WFCountType="Items")
            group = start_repeat(metric, samples)
            pattern = "yyyy-MM-dd" if unit else "yyyy-MM-dd'T'HH:mm:ssXXXXX"
            start = format_date(f"{metric}-start", date_source, pattern)
            if metric == "distance_km":
                add("round", "rounded-distance", WFInput=attachment(value),
                    WFRoundTo="Hundredths", WFRoundMode="Normal")
                value = output("rounded-distance", "Rounded Number")
            parts = [f"{metric}|", start, "|", value]
            if metric == "sleep":
                end = format_date("sleep-end", property_ref("End Date"), pattern)
                parts = ["sleep|", start, "|", end, "|",
                         value, "|", property_ref("Duration")]
            append_line(metric, parts)
            add("repeat.each", GroupingIdentifier=group, WFControlFlowMode=2)

        add("text.combine", "lines", text=attachment({"Type": "Variable", "VariableName": "Lines"}),
            WFTextSeparator="New Lines")
        post(output("lines", "Combined Text"), "response",
             "shortcut_sleep" if with_sleep else "shortcut_base", "all" if with_sleep else "base")
        if fixture is not None:
            written = response_field("response", "written", "written")
            summary = text("讀到步數樣本條數：", output("steps-count", "Count"),
                           "\n距離樣本條數：", output("distance_km-count", "Count"),
                           "\n伺服器 written 天數：", written)
            add("gettext", "summary", WFTextActionText=summary)
            add("gettext", WFTextActionText=text(output("summary", "Text")))
    if fixture is None:
        add("nothing")
    return {
        "WFWorkflowActions": actions,
        "WFWorkflowClientVersion": "3036.0.4",
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowIcon": {"WFWorkflowIconStartColor": 4274264319, "WFWorkflowIconGlyphNumber": 59511},
        "WFWorkflowTypes": [],
        "WFWorkflowImportQuestions": [] if fixture is not None else [
            {"ActionIndex": 0, "ParameterKey": "WFTextActionText", "Category": "Parameter",
             "Text": "Your HTTPS Worker endpoint ending in /ingest", "DefaultValue": ENDPOINT},
            {"ActionIndex": 1, "ParameterKey": "WFTextActionText", "Category": "Parameter",
             "Text": "Your Worker API token (saved in this shortcut)", "DefaultValue": TOKEN_PLACEHOLDER},
        ],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--with-sleep", action="store_true")
    modes.add_argument("--watch", action="store_true")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--native-fixture", choices=("populated", "empty"))
    parser.add_argument("--fixture-url")
    args = parser.parse_args()
    if args.native_fixture is not None and args.output is None:
        parser.error("--native-fixture requires an explicit --output")
    if args.fixture_url is not None and args.native_fixture is None:
        parser.error("--fixture-url requires --native-fixture")
    if args.watch and args.native_fixture is not None:
        parser.error("--watch cannot be used with --native-fixture")
    suffix = "-Watch" if args.watch else "-Sleep" if args.with_sleep else ""
    name = f"Apple-Health-Sync{suffix}.shortcut"
    workflow = build(args.with_sleep, watch=args.watch, fixture=args.native_fixture, fixture_url=args.fixture_url)
    (args.output or Path(name)).write_bytes(plistlib.dumps(workflow))


if __name__ == "__main__":
    main()
