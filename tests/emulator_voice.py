"""Voice service for SDK QEMU tests that inject a scripted transcription."""
from libpebble2.services.voice import VoiceService


class ScriptedVoiceService(VoiceService):
    def _handle_audio_frame(self, session_id, frame_data):
        # Late QEMU audio frames are expected after send_dictation_result resets the session.
        # These tests use scripted text, not microphone data.
        pass
