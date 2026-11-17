import copy
import importlib.util
import subprocess
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("notifier", Path(__file__).parents[1] / "ops/proton-health-notify.py")
notifier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(notifier)


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 10, 22, 13, 0, tzinfo=timezone.utc)
        self.bridge = "n8n-hydroxide:1143"
        self.event = {"type": "bridge_cooldown", "bridge": self.bridge,
                      "createdAt": (self.now - timedelta(hours=2)).isoformat(), "eventId": "outage-1"}
        self.health = {"events": [self.event]}
        self.state = {"events": {"outage-1": self.now.isoformat()}}
        self.sent = []
        self.post = patch.object(notifier, "post_message", side_effect=self.sent.append)
        self.write = patch.object(notifier, "atomic_write")
        self.post.start()
        self.write.start()
        self.addCleanup(self.post.stop)
        self.addCleanup(self.write.stop)

    def invoke(self, proof):
        notifier.notify_verified_bridge_recoveries(self.health, self.state, self.now, lambda since: proof)

    def proof(self):
        return {self.bridge: (self.now - timedelta(seconds=30), "Node", "account", "INBOX")}

    def test_no_proof_is_not_recovery(self):
        self.invoke({})
        self.assertEqual(self.sent, [])
        self.assertNotIn("recoveredAt", self.state["bridgeIncidents"][self.bridge])

    def test_success_notifies_once_across_restart(self):
        self.invoke(self.proof())
        self.state = copy.deepcopy(self.state)
        self.invoke(self.proof())
        self.assertEqual(len(self.sent), 1)
        self.assertIn("completed mail poll", self.sent[0])

    def test_old_success_rejected(self):
        self.invoke({self.bridge: (self.now - timedelta(hours=3), "Node", "account", "Spam")})
        self.assertEqual(self.sent, [])

    def test_other_bridge_rejected(self):
        self.invoke({"other:1143": next(iter(self.proof().values()))})
        self.assertEqual(self.sent, [])

    def test_native_recovery_deduplicated(self):
        self.health["events"].append({"type": "bridge_recovered", "bridge": self.bridge,
                                      "createdAt": self.now.isoformat(), "eventId": "native"})
        self.state["events"]["native"] = self.now.isoformat()
        self.invoke(self.proof())
        self.assertEqual(self.sent, [])

    def test_second_incident_notifies_again(self):
        self.invoke(self.proof())
        second = {**self.event, "eventId": "outage-2", "createdAt": (self.now - timedelta(minutes=1)).isoformat()}
        self.health["events"].append(second)
        self.state["events"]["outage-2"] = self.now.isoformat()
        self.invoke(self.proof())
        self.assertEqual(len(self.sent), 2)

    def test_failed_post_does_not_close_incident(self):
        with patch.object(notifier, "post_message", side_effect=RuntimeError("offline")):
            with self.assertRaises(RuntimeError):
                self.invoke(self.proof())
        self.assertNotIn("recoveredAt", self.state["bridgeIncidents"][self.bridge])
        self.invoke(self.proof())
        self.assertEqual(len(self.sent), 1)

    def test_docker_failure_does_not_report_recovered(self):
        def fail(since):
            raise subprocess.TimeoutExpired("docker", 30)
        notifier.notify_verified_bridge_recoveries(self.health, self.state, self.now, fail)
        self.assertEqual(self.sent, [])

    def test_parser_requires_completed_poll_not_canary_or_restart(self):
        stdout = '2026-10-22T12:59:20.123456789Z Proton Hydroxide bridge "n8n-hydroxide:1143" recovered by canary probe.\n'
        stderr = '2026-10-22T12:59:30.123456789Z Proton Hydroxide bridge "n8n-hydroxide:1143" healthy via Node -> account [Spam] (queueDepth=3).\n'
        with patch.object(notifier.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, stdout, stderr)):
            result = notifier.recent_verified_polls(self.now - timedelta(minutes=1))
        self.assertEqual(result[self.bridge][1:], ("Node", "account", "Spam"))


if __name__ == "__main__":
    unittest.main()
