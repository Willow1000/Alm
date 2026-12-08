import ReactMarkdown from "react-markdown"
import { Prism as SyntaxHighlighter } from "react-syntax-highlighter"
import { vscDarkPlus } from "react-syntax-highlighter/dist/esm/styles/prism"
import remarkGfm from "remark-gfm"

export default function Markdown({ children }: { children: string }) {
  return (
    <div className="md">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          ),
          pre: ({ children }) => <>{children}</>,
          code: ({ className, children }) => {
            const text = String(children).replace(/\n$/, "")
            const language = /language-(\w+)/.exec(className || "")?.[1]
            if (!language && !text.includes("\n")) return <code>{children}</code>
            return (
              <SyntaxHighlighter
                language={language || "text"}
                style={vscDarkPlus}
                customStyle={{
                  margin: "8px 0",
                  borderRadius: 10,
                  fontSize: 12.5,
                  background: "rgba(0,0,0,0.45)"
                }}
              >
                {text}
              </SyntaxHighlighter>
            )
          }
        }}
      >
        {children}
      </ReactMarkdown>
    </div>
  )
}
