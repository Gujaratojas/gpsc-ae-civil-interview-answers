# GPSC AE Civil Interview Answer Helper

A small web app. You upload or paste a GPSC Assistant Engineer (Civil) interview transcript. The app finds the questions and asks an LLM for an ideal answer to each one, written in Gujarati with English technical terms. Each result shows the question, the candidate's answer (if present), the ideal answer and a category.

## Setup

The project has zero third-party dependencies, so there is no `npm install`. It needs Node.js 18 or newer (built-in `fetch` and `node:test`).

```sh
cp .env.example .env
# edit .env and set LLM_API_KEY
npm start
```

Open http://localhost:3000.

## Configuration

Settings are read from the environment, or from `.env` (loaded by a small built-in loader).

| Variable | Default | Meaning |
| --- | --- | --- |
| `LLM_API_KEY` | empty | API key for the LLM provider. Required unless `LLM_MOCK=1`. |
| `LLM_BASE_URL` | `https://api.openai.com/v1` | Base URL of any OpenAI-compatible chat completions API. |
| `LLM_MODEL` | `gpt-4o-mini` | Model name sent to the provider. |
| `PORT` | `3000` | HTTP port. |
| `LLM_MOCK` | `0` | Set to `1` to return canned Gujarati answers without calling any API. |
| `MAX_UPLOAD_MB` | `5` | Maximum upload size in MB. The page also checks 5 MB in the browser. |

### Mock mode

`LLM_MOCK=1 npm start` runs the whole app offline with canned answers. No key is needed.

## API

`POST /api/analyze` accepts either `multipart/form-data` with a `file` field (`.txt`, `.docx`, `.pdf`) or JSON `{"text": "..."}`. It returns `{"questions":[{"question","candidateAnswer","idealAnswer","category"}]}`. Errors return `{"error": "<message>", "code": "<CODE>"}`.

| Status | Code | When |
| --- | --- | --- |
| 400 | `NO_QUESTIONS` | No questions were detected in the transcript. |
| 400 | `NO_INPUT`, `EMPTY`, `BAD_JSON`, `BAD_MULTIPART`, `BAD_DOCX` | Missing, empty or unreadable input. |
| 413 | `TOO_LARGE` | File larger than `MAX_UPLOAD_MB`, or pasted text over 50,000 characters. |
| 415 | `UNSUPPORTED_TYPE` | File type other than `.txt`, `.docx`, `.pdf`, or an unsupported content type. |
| 422 | `PDF_NO_TEXT` | No text could be extracted from the PDF. |
| 502 | `LLM_HTTP_<status>`, `LLM_BAD_JSON` | The LLM provider returned an error or an unreadable answer. |
| 503 | `LLM_KEY_MISSING` | `LLM_API_KEY` is not set and mock mode is off. |
| 504 | `LLM_TIMEOUT`, `LLM_UNREACHABLE` | The LLM provider timed out or could not be reached. |
| 500 | `INTERNAL` | Unexpected server error. |

`GET /api/health` returns `{"status":"ok"}`.

## Tests

```sh
npm test
```

Tests run offline and never call a real LLM.

## Limits and notes

- PDF text extraction is best effort and may fail on scanned or unusual PDFs (422 `PDF_NO_TEXT`). Pasting the text, or using `.docx` or `.txt`, is recommended.
- Pasted text is limited to 50,000 characters.
- AI-generated answers can be wrong or outdated. Verify them against IS codes and standard textbooks before relying on them.
- Privacy: the transcript text is sent to the configured LLM provider (`LLM_BASE_URL`). Do not upload anything you are not willing to share with that provider. The server does not store transcripts or log them.
- Results can be copied per question, copied all, downloaded as UTF-8 `.txt`, or saved as PDF through the browser print dialog.
