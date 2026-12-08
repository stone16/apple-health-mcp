"""Build unsigned Shortcuts candidates using only Python's standard library."""

import argparse
import plistlib
import uuid
from pathlib import Path


ENDPOINT = "https://YOUR-WORKER.example/ingest"
SENTINEL = "ASK_EACH_RUN"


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


def build(with_sleep=False):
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

    def format_date(name, property_name, pattern):
        add("format.date", name, WFDate=text(property_ref(property_name)),
            WFDateFormatStyle="Custom", WFDateFormat="Custom", WFDateFormatString=pattern)
        return output(name, "Formatted Date")

    add("gettext", "endpoint", WFTextActionText=text(ENDPOINT))
    add("gettext", "sentinel", WFTextActionText=text(SENTINEL))
    stop_unless_valid("sentinel-guard", output("sentinel", "Text"), 5,
                      "Delete and reimport this shortcut. Keep the token setting unchanged.",
                      WFConditionalActionString=text(SENTINEL))
    add("text.match", "checked-url", text=attachment(output("endpoint", "Text")),
        WFMatchTextPattern=r"\Ahttps://[A-Za-z0-9](?:[A-Za-z0-9.\-]*[A-Za-z0-9])?(?::[0-9]{1,5})?/ingest\z",
        WFMatchTextCaseSensitive=True)
    stop_unless_valid("url-guard", output("checked-url", "Matches"), 101,
                      "Use the HTTPS URL of your Worker ending in /ingest.")
    add("ask", "token", WFInputType="Text", WFAskActionPrompt="API token for this run",
        WFAllowsMultilineText=False)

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
        add("filter.health.quantity", metric, **params)
        group = identifier(f"{metric}-repeat")
        add("repeat.each", GroupingIdentifier=group, WFControlFlowMode=0,
            WFInput=attachment(output(metric, "Health Samples")))
        pattern = "yyyy-MM-dd" if unit else "yyyy-MM-dd'T'HH:mm:ssXXXXX"
        start = format_date(f"{metric}-start", "Start Date", pattern)
        value = property_ref("Value")
        if metric == "distance_km":
            add("round", "rounded-distance", WFInput=attachment(value),
                WFRoundTo="Hundredths", WFRoundMode="Normal")
            value = output("rounded-distance", "Rounded Number")
        parts = [f"{metric}|", start, "|", value]
        if metric == "sleep":
            end = format_date("sleep-end", "End Date", pattern)
            parts = ["sleep|", start, "|", end, "|",
                     value, "|", property_ref("Duration")]
        add("gettext", f"{metric}-line", WFTextActionText=text(*parts))
        add("appendvariable", WFVariableName="Lines", WFInput=attachment(output(f"{metric}-line", "Text")))
        add("repeat.each", GroupingIdentifier=group, WFControlFlowMode=2)

    add("text.combine", "lines", text=attachment({"Type": "Variable", "VariableName": "Lines"}),
        WFTextSeparator="New Lines")
    add("downloadurl", "response", WFURL=text(output("endpoint", "Text")), WFHTTPMethod="POST",
        WFHTTPBodyType="JSON", WFHTTPHeaders=dictionary(
            Authorization=text("Bearer ", output("token", "Provided Input")),
            **{"Content-Type": text("application/json"), "User-Agent": text("apple-health-mcp-shortcut/1.0")},
        ),
        WFJSONValues=dictionary(lines=text(output("lines", "Combined Text"))))
    add("getvalueforkey", "written", WFInput=attachment(output("response", "Contents of URL")),
        WFDictionaryKey=text("written"), WFGetDictionaryValueType="Value")
    written = output("written", "Dictionary Value")
    written["Aggrandizements"] = [{"Type": "WFCoercionVariableAggrandizement",
                                   "CoercionItemClass": "WFNumberContentItem"}]
    branch("result", 0, WFInput={"Type": "Variable", "Variable": attachment(written)},
           WFCondition=2, WFNumberValue="0")
    add("nothing")
    add("notification", WFNotificationActionBody="Health days accepted.")
    branch("result", 1)
    add("nothing")
    add("alert", WFAlertActionTitle="No health days accepted",
        WFAlertActionMessage="Check Health access, recent samples, and your Worker endpoint.",
        WFAlertActionCancelButtonShown=False)
    branch("result", 2)
    add("nothing")
    return {
        "WFWorkflowActions": actions,
        "WFWorkflowClientVersion": "3036.0.4",
        "WFWorkflowMinimumClientVersion": 900,
        "WFWorkflowIcon": {"WFWorkflowIconStartColor": 4274264319, "WFWorkflowIconGlyphNumber": 59511},
        "WFWorkflowTypes": [],
        "WFWorkflowImportQuestions": [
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
    args = parser.parse_args()
    name = "Apple-Health-Sync-With-Sleep.shortcut" if args.with_sleep else "Apple-Health-Sync.shortcut"
    (args.output or Path(name)).write_bytes(plistlib.dumps(build(args.with_sleep)))


if __name__ == "__main__":
    main()
