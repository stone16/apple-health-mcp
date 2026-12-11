import copy
import unittest

from build_shortcut import build
from public_package import AuditError, SIGNER_METADATA, VARIANTS, audit_generic, compare_workflows


class PublicPackageTest(unittest.TestCase):
    def setUp(self):
        self.expected = build(watch=True)
        self.segments = VARIANTS["Apple-Health-Sync-Watch.shortcut"][1]

    def test_public_workflow_guards(self):
        audit_generic(self.expected, self.segments)
        cases = ("endpoint", "token", "segments", "embedded URL", "email")
        for case in cases:
            with self.subTest(case=case):
                workflow = copy.deepcopy(self.expected)
                segments = self.segments
                if case == "endpoint":
                    workflow["WFWorkflowImportQuestions"][0]["DefaultValue"] = "https://private.example/ingest"
                elif case == "token":
                    workflow["WFWorkflowActions"][1]["WFWorkflowActionParameters"]["WFTextActionText"]["Value"][
                        "string"] = "synthetic-planted-credential-marker"
                elif case == "segments":
                    segments = list(reversed(segments))
                elif case == "embedded URL":
                    workflow["Extra"] = "https://another.example/path"
                else:
                    workflow["Extra"] = "fixture@example.com"
                with self.assertRaises(AuditError):
                    audit_generic(workflow, segments)

    def test_only_observed_signing_metadata_can_differ(self):
        signed = copy.deepcopy(self.expected) | SIGNER_METADATA
        compare_workflows(signed, self.expected)
        with self.assertRaises(AuditError):
            compare_workflows(signed | {"NewKey": "value"}, self.expected)
        with self.assertRaises(AuditError):
            compare_workflows(signed | {"WFWorkflowHasOutputFallback": 0}, self.expected)
        signed["WFWorkflowActions"].reverse()
        with self.assertRaises(AuditError):
            compare_workflows(signed, self.expected)
