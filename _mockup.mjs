import http from 'node:http';
http.createServer(async (req,res)=>{
  let raw=''; for await (const b of req) raw+=b;
  res.writeHead(200,{'content-type':'text/event-stream'});
  res.write(`data: ${JSON.stringify({event:'message',conversation_id:'c1',message_id:'m1',answer:'你好'})}\n\n`);
  res.write(`data: ${JSON.stringify({event:'message_end',conversation_id:'c1',message_id:'m1'})}\n\n`);
  res.end();
}).listen(8917);
