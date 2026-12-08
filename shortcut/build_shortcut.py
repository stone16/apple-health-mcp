"""Build unsigned Shortcuts candidates using only Python's standard library."""

import argparse
import plistlib
import re
import uuid
from pathlib import Path


ENDPOINT = "https://YOUR-WORKER.example/ingest"
SENTINEL = "ASK_EACH_RUN"
FIXTURE_TOKEN = "synthetic-native-shortcuts-local-only-token"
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


def build(with_sleep=False, *, fixture=None, fixture_url=None):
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

    def stop_unless_valid(group, ref, condition, message, **params):
        branch(group, 0, WFInput={"Type": "Variable", "Variable": attachment(ref)},
               WFCondition=condition, **params)
        add("alert", WFAlertActionTitle="Sync setup", WFAlertActionMessage=message,
            WFAlertActionCancelButtonShown=False)
        add("exit")
        branch(group, 2)

    def format_date(name, source, pattern):
        add("format.date", name, WFDate=text(source),
            WFDateFormatStyle="Custom", WFDateFormat=pattern)
        return output(name, "Formatted Date")

    add("gettext", "endpoint", WFTextActionText=text(fixture_url if fixture is not None else ENDPOINT))
    add("gettext", "sentinel", WFTextActionText=text(SENTINEL))
    stop_unless_valid("sentinel-guard", output("sentinel", "Text"), 5,
                      "Delete and reimport this shortcut. Keep the token setting unchanged.",
                      WFConditionalActionString=text(SENTINEL))
    add("text.match", "checked-url", text=text(output("endpoint", "Text")),
        WFMatchTextPattern=FIXTURE_URL_PATTERN if fixture is not None else WORKER_URL_PATTERN,
        WFMatchTextCaseSensitive=True)
    stop_unless_valid("url-guard", output("checked-url", "Matches"), 101,
                      "Replace the example address with your HTTPS Worker URL ending in /ingest.")
    if fixture is None:
        add("ask", "token", WFInputType="Text", WFAskActionPrompt="API token for this run",
            WFAllowsMultilineText=False)
    else:
        add("gettext", "token", WFTextActionText=text(FIXTURE_TOKEN))

    add("gettext", "empty-lines", WFTextActionText=text(" "))
    add("setvariable", WFVariableName="Lines", WFInput=attachment(output("empty-lines", "Text")))
    metrics = [("steps", "Steps", "count"), ("distance_km", "Walking + Running Distance", "km")]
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
        if unit:
            add("count", f"{metric}-count", Input=attachment(samples), WFCountType="Items")
        group = identifier(f"{metric}-repeat")
        add("repeat.each", GroupingIdentifier=group, WFControlFlowMode=0,
            WFInput=attachment(samples))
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
        add("gettext", f"{metric}-line", WFTextActionText=text(*parts))
        add("appendvariable", WFVariableName="Lines", WFInput=attachment(output(f"{metric}-line", "Text")))
        add("repeat.each", GroupingIdentifier=group, WFControlFlowMode=2)

    add("text.combine", "lines", text=attachment({"Type": "Variable", "VariableName": "Lines"}),
        WFTextSeparator="New Lines")
    add("downloadurl", "response", WFURL=text(output("endpoint", "Text")), WFHTTPMethod="POST",
        WFHTTPBodyType="JSON", WFHTTPHeaders=dictionary(
            Authorization=text("Bearer ", output("token", "Provided Input" if fixture is None else "Text")),
            **{"Content-Type": text("application/json"), "User-Agent": text("apple-health-mcp-shortcut/1.0")},
        ),
        WFJSONValues=dictionary(lines=text(output("lines", "Combined Text"))))
    add("getvalueforkey", "written", WFInput=attachment(output("response", "Contents of URL")),
        WFDictionaryKey=text("written"), WFGetDictionaryValueType="Value")
    written = output("written", "Dictionary Value")
    written["Aggrandizements"] = [{"Type": "WFCoercionVariableAggrandizement",
                                   "CoercionItemClass": "WFNumberContentItem"}]
    summary = text("讀到步數樣本條數：", output("steps-count", "Count"),
                   "\n距離樣本條數：", output("distance_km-count", "Count"),
                   "\n伺服器 written 天數：", written)
    add("gettext", "summary", WFTextActionText=summary)
    add("showresult", Text=text(output("summary", "Text")))
    if fixture is not None:
        add("gettext", WFTextActionText=text(output("summary", "Text")))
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
             "Text": "Leave this value unchanged. Never paste a token here.", "DefaultValue": SENTINEL},
        ],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--with-sleep", action="store_true")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--native-fixture", choices=("populated", "empty"))
    parser.add_argument("--fixture-url")
    args = parser.parse_args()
    if args.native_fixture is not None and args.output is None:
        parser.error("--native-fixture requires an explicit --output")
    if args.fixture_url is not None and args.native_fixture is None:
        parser.error("--fixture-url requires --native-fixture")
    name = "Apple-Health-Sync-With-Sleep.shortcut" if args.with_sleep else "Apple-Health-Sync.shortcut"
    (args.output or Path(name)).write_bytes(plistlib.dumps(build(args.with_sleep, fixture=args.native_fixture, fixture_url=args.fixture_url)))


if __name__ == "__main__":
    main()
