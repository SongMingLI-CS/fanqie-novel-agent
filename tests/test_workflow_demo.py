import tempfile
import unittest
from pathlib import Path

from novel_agent.workflow_demo import run_demo


class WorkflowDemoTests(unittest.TestCase):
    def test_http_submission_recovery_sse_review_and_export(self):
        with tempfile.TemporaryDirectory() as directory:
            result = run_demo(Path(directory))
            self.assertEqual(result['mode'], 'offline_fixture')
            self.assertEqual(result['interruptedRun']['status'], 'PENDING')
            self.assertEqual(result['resumedModelCalls'], 2)
            self.assertEqual(result['finalJob']['status'], 'SUCCEEDED')
            self.assertEqual(result['finalRun']['status'], 'SUCCEEDED')
            self.assertTrue(result['review']['passed'])
            self.assertEqual(result['chapterStatus'], 'EXPORTED')
            self.assertGreater(result['sseFrames'], 0)
            self.assertTrue(result['sseResumeVerified'])
            self.assertTrue(Path(result['exportPath']).is_file())
            self.assertEqual(Path(result['exportPath']).read_text(encoding='utf-8').count(result['text']), 1)
            with self.assertRaises(FileExistsError):
                run_demo(Path(directory))


if __name__ == '__main__':
    unittest.main()
