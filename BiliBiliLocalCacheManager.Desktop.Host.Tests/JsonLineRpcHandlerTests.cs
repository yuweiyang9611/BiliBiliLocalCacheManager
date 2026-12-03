using System.Text.Json;
using BiliBiliLocalCacheManager.Desktop.Host.Rpc;

namespace BiliBiliLocalCacheManager.Desktop.Host.Tests;

public sealed class JsonLineRpcHandlerTests
{
    [Fact]
    public async Task DispatchForwardsParametersAndFlushesProgressBeforeResult()
    {
        var replies = await RunAsync("""{"id":"a","method":"echo","params":{"value":42}}""");
        Assert.Collection(replies, progress =>
        {
            Assert.Equal("progress", progress.GetProperty("event").GetString());
            var payload = progress.GetProperty("payload");
            Assert.Equal("a", payload.GetProperty("requestId").GetString());
            Assert.Equal("working", payload.GetProperty("stage").GetString());
        }, response =>
        {
            Assert.Equal("a", response.GetProperty("id").GetString());
            Assert.Equal(42, response.GetProperty("result").GetInt32());
        });
    }

    [Fact]
    public async Task CancelAcknowledgesAndInterruptsRunningHandler()
    {
        var handler = new StubHandler();
        var requests = """
            {"id":"a","method":"wait"}
            {"id":"b","method":"cancel","params":{"requestId":"a"}}
            """;
        var replies = await RunAsync(requests, handler);
        var responses = replies.ToDictionary(reply => reply.GetProperty("id").GetString()!);
        Assert.True(responses["b"].GetProperty("result").GetProperty("cancelled").GetBoolean());
        Assert.Equal("cancelled", responses["a"].GetProperty("error").GetProperty("code").GetString());
    }

    [Theory]
    [InlineData("known", "example_error", "example detail")]
    [InlineData("unexpected", "operation_failed", "System.InvalidOperationException")]
    public async Task MapsHandlerExceptions(string method, string code, string detail)
    {
        var replies = await RunAsync(JsonSerializer.Serialize(new { id = "a", method }));
        var error = Assert.Single(replies).GetProperty("error");
        Assert.Equal(code, error.GetProperty("code").GetString());
        Assert.Equal("example message", error.GetProperty("message").GetString());
        var details = error.GetProperty("details");
        Assert.Equal(detail, method == "known" ? details.GetString() : details.GetProperty("exceptionType").GetString());
    }

    private static async Task<JsonElement[]> RunAsync(string requests, IJsonLineRpcHandler? handler = null)
    {
        using var input = new StringReader(requests);
        using var output = new StringWriter();
        await new JsonLineRpcServer(handler ?? new StubHandler(), input, output).RunAsync().WaitAsync(TimeSpan.FromSeconds(5));
        return output.ToString()
            .Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Select(line => JsonSerializer.Deserialize<JsonElement>(line))
            .ToArray();
    }

    private sealed class StubHandler : IJsonLineRpcHandler
    {
        public event EventHandler<HostProgressEvent>? ProgressReported;

        public async Task<object?> DispatchAsync(
            string requestId,
            string method,
            JsonElement parameters,
            CancellationToken cancellationToken)
        {
            switch (method)
            {
                case "echo":
                    ProgressReported?.Invoke(this, new HostProgressEvent(requestId, "echo", "working"));
                    return parameters.GetProperty("value").GetInt32();
                case "wait":
                    await Task.Delay(TimeSpan.FromSeconds(10), cancellationToken);
                    return null;
                case "known":
                    throw new RpcException("example_error", "example message", "example detail");
                case "unexpected":
                    throw new InvalidOperationException("example message");
                default:
                    throw new RpcException("method_not_found", $"Unknown method '{method}'.");
            }
        }
    }
}
