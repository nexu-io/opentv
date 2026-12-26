# Use a ComfyUI graph on your RunPod Serverless worker

Connect a queue-based endpoint that you operate with [worker-comfyui 5 or newer](https://github.com/runpod-workers/worker-comfyui#api). The `runpod-comfyui` entry runs your graph. It supports one text-to-image result per request. RunPod may charge for GPU time.

For a worker that already serves the OpenAI API, use its [OpenAI-compatible base URL](https://docs.runpod.io/serverless/vllm/overview) ending in `/openai/v1` and skip the graph setup below.

## Prepare the graph

1. In ComfyUI, export a working text-to-image graph in **API format**. You can also copy the [example graph](../scripts/local-h3/comfy-image.example.json) and replace `your-checkpoint.safetensors` with a checkpoint present on your worker.
2. Put `{{PROMPT}}` in a text input and, if needed, `{{NEGATIVE_PROMPT}}` in the negative text input. Use the strings `"{{WIDTH}}"`, `"{{HEIGHT}}"` and `"{{SEED}}"` as complete values for the numeric inputs. OpenTV substitutes numbers before submission.
3. Set batch size to 1 and save one image. Use inline base64 output. The adapter rejects reference uploads, editing, masks, S3 links and responses with multiple images.
4. Review the entire graph. The worker receives the graph, prompts, dimensions and seed. Remove private paths, secrets and unrelated nodes. Keep the RunPod API key out of the graph.

## Bind one graph to each endpoint

Set `OPENTV_RUNPOD_IMAGE_WORKFLOWS` in the OpenTV server environment. Its value is a JSON object mapping each endpoint ID to an absolute path on the machine running OpenTV. Restart the server after changing this mapping.

For example, to start a development server from a POSIX shell, substitute your endpoint ID and file path in the following commands.

```sh
export OPENTV_RUNPOD_IMAGE_WORKFLOWS='{"myendpointid":"/work/graphs/portrait.json"}'
npm run dev
```

In PowerShell, you can use forward slashes for the path.

```powershell
$env:OPENTV_RUNPOD_IMAGE_WORKFLOWS = '{"myendpointid":"C:/work/graphs/portrait.json"}'
npm run dev
```

Only explicitly mapped IDs can run a graph. Local ComfyUI workflows stay separate.

## Connect and generate

1. Under **Settings → Model providers**, add a custom OpenAI-compatible channel for this endpoint. Enter `https://api.runpod.ai/v2/myendpointid` with your actual endpoint ID and its RunPod key. Leave off `/run`.
2. Test the connection. OpenTV reads the configured graph and checks [endpoint health](https://docs.runpod.io/serverless/endpoints/operation-reference#health). This does not start inference or verify remote checkpoints.
3. Save the channel and refresh models. On an image node choose **RunPod ComfyUI**, enter a prompt, and select a 1K ratio (1:1, 16:9, 9:16, 4:3 or 3:4).
4. Generate. OpenTV [submits one asynchronous job](https://docs.runpod.io/serverless/endpoints/operation-reference#run) and checks the returned job ID. The encoded request must fit in 10 MB. Processing stops locally after 15 minutes.

Canceling while waiting requests cancellation of that job only. Cancellation depends on the remote worker. If submission or polling is interrupted, check the RunPod dashboard before starting a new job to avoid paying twice.
